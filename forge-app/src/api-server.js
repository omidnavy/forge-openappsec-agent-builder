import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { getJob, listJobs, requestJobCancellation } from './job-store.js';
import { createBuildPlan } from './build-planner.js';
import { loadProductCatalogue } from './catalogue.js';
import { inspectBuildContext } from './containerfile-generator.js';
import { resolveDependencyGraph } from './dependency-resolver.js';
import { getCpuProfile } from './cpu-profiles.js';
import { generateReferenceBuildContext } from './reference-containerfile.js';
import { buildReferenceImage } from './reference-image-builder.js';

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,512}$/;
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function tokenDigest(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new Error('Forge API token must be 32 to 512 URL-safe characters');
  }
  return createHash('sha256').update(token, 'utf8').digest();
}

function authorized(request, expectedDigest) {
  const header = typeof request.headers.authorization === 'string'
    ? request.headers.authorization
    : '';
  const match = /^Bearer ([A-Za-z0-9._~-]{32,512})$/.exec(header);
  const candidate = match ? match[1] : '';
  const actualDigest = createHash('sha256').update(candidate, 'utf8').digest();
  const matches = timingSafeEqual(actualDigest, expectedDigest);
  return Boolean(match && matches);
}


const MAX_PLAN_BODY_BYTES = 1024 * 1024;
const MAX_IMAGE_BODY_BYTES = 64 * 1024;
const REQUEST_FIELDS = new Set([
  'product', 'version', 'platform', 'cpu_profile', 'toolchain',
  'compiler_version', 'compiler_report', 'include_optional',
]);

function apiInputError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.apiCode = code;
  error.publicMessage = message;
  return error;
}

async function readPlanRequestBody(request) {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) {
    request.resume();
    throw apiInputError(415, 'UNSUPPORTED_MEDIA_TYPE', 'The plan endpoint requires application/json.');
  }
  const declaredLength = request.headers['content-length'];
  if (declaredLength && Number(declaredLength) > MAX_PLAN_BODY_BYTES) {
    request.resume();
    throw apiInputError(413, 'PAYLOAD_TOO_LARGE', 'The plan request exceeds the 1 MiB limit.');
  }

  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_PLAN_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(Buffer.from(chunk));
  }
  if (tooLarge) throw apiInputError(413, 'PAYLOAD_TOO_LARGE', 'The plan request exceeds the 1 MiB limit.');
  if (total === 0) throw apiInputError(400, 'BAD_REQUEST', 'The plan request body must be a JSON object.');
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw apiInputError(400, 'BAD_REQUEST', 'The plan request body must contain valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw apiInputError(400, 'BAD_REQUEST', 'The plan request body must be a JSON object.');
  }
  return value;
}

async function readImageRequestBody(request) {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) {
    request.resume();
    throw apiInputError(415, 'UNSUPPORTED_MEDIA_TYPE', 'The image endpoint requires application/json.');
  }
  const declaredLength = request.headers['content-length'];
  if (declaredLength && Number(declaredLength) > MAX_IMAGE_BODY_BYTES) {
    request.resume();
    throw apiInputError(413, 'PAYLOAD_TOO_LARGE', 'The image request exceeds the 64 KiB limit.');
  }
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_IMAGE_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(Buffer.from(chunk));
  }
  if (tooLarge) throw apiInputError(413, 'PAYLOAD_TOO_LARGE', 'The image request exceeds the 64 KiB limit.');
  if (total === 0) throw apiInputError(400, 'BAD_REQUEST', 'The image request body must be a JSON object.');
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw apiInputError(400, 'BAD_REQUEST', 'The image request body must contain valid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw apiInputError(400, 'BAD_REQUEST', 'The image request body must be a JSON object.');
  }
  return value;
}

function validateImageRequest(value) {
  const allowed = new Set(['product', 'cpu_profile', 'tag', 'engine', 'platform', 'build_contexts', 'target', 'push', 'oci_archive']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw apiInputError(400, 'BAD_REQUEST', 'The image request contains an unsupported field.');
  }
  for (const key of ['product', 'tag']) {
    if (!Object.hasOwn(value, key)) throw apiInputError(400, 'BAD_REQUEST', 'A required image field is missing.');
  }
  if (typeof value.product !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.product)) {
    throw apiInputError(400, 'BAD_REQUEST', 'The product identifier is invalid.');
  }
  const profile = value.cpu_profile === undefined ? 'generic' : value.cpu_profile;
  if (typeof profile !== 'string' || profile.length > 64) {
    throw apiInputError(400, 'BAD_REQUEST', 'The CPU profile is invalid.');
  }
  try { getCpuProfile(profile); }
  catch { throw apiInputError(400, 'BAD_REQUEST', 'The CPU profile is unknown.'); }
  if (typeof value.tag !== 'string' || value.tag.length > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(value.tag)) {
    throw apiInputError(400, 'BAD_REQUEST', 'The image tag is invalid.');
  }
  const platform = value.platform === undefined ? 'linux/amd64' : value.platform;
  if (platform !== 'linux/amd64') {
    throw apiInputError(400, 'BAD_REQUEST', 'The current CPU-profile catalogue supports only linux/amd64 image builds.');
  }
  if (value.target !== undefined &&
      (typeof value.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.target))) {
    throw apiInputError(400, 'BAD_REQUEST', 'The build target is invalid.');
  }
  if (value.engine !== undefined && !['podman', 'buildx'].includes(value.engine)) {
    throw apiInputError(400, 'BAD_REQUEST', 'engine must be podman or buildx.');
  }
  if (value.push !== undefined && typeof value.push !== 'boolean') {
    throw apiInputError(400, 'BAD_REQUEST', 'push must be a boolean.');
  }
  if (value.oci_archive !== undefined && typeof value.oci_archive !== 'boolean') {
    throw apiInputError(400, 'BAD_REQUEST', 'oci_archive must be a boolean.');
  }
  if (value.push === true && value.oci_archive === true) {
    throw apiInputError(400, 'BAD_REQUEST', 'Choose either push or oci_archive output.');
  }
  const buildContexts = value.build_contexts === undefined ? {} : value.build_contexts;
  if (!buildContexts || typeof buildContexts !== 'object' || Array.isArray(buildContexts) ||
      Object.getPrototypeOf(buildContexts) !== Object.prototype) {
    throw apiInputError(400, 'BAD_REQUEST', 'build_contexts must be a JSON object of named image references.');
  }
  for (const [name, source] of Object.entries(buildContexts)) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name) ||
        typeof source !== 'string' || source.length > 2048 ||
        !source.startsWith('docker-image://') ||
        /[\s\u0000-\u001f]/.test(source) ||
        source.length === 'docker-image://'.length) {
      throw apiInputError(400, 'BAD_REQUEST', 'Each API build context must be a named docker-image:// reference.');
    }
  }
  return {
    product: value.product,
    cpu_profile: profile,
    tag: value.tag,
    engine: value.engine || 'podman',
    platform,
    build_contexts: buildContexts,
    ...(value.target !== undefined ? { target: value.target } : {}),
    push: value.push === true,
    oci_archive: value.oci_archive === true,
  };
}

function validatePlanRequest(value) {
  for (const key of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(key)) {
      throw apiInputError(400, 'BAD_REQUEST', 'The plan request contains an unsupported field.');
    }
  }
  for (const key of ['product', 'platform', 'toolchain', 'compiler_version', 'compiler_report']) {
    if (!Object.hasOwn(value, key)) throw apiInputError(400, 'BAD_REQUEST', 'A required plan field is missing.');
  }
  if (typeof value.product !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.product)) {
    throw apiInputError(400, 'BAD_REQUEST', 'The product identifier is invalid.');
  }
  if (value.version !== undefined &&
      (typeof value.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(value.version))) {
    throw apiInputError(400, 'BAD_REQUEST', 'The product version is invalid.');
  }
  if (typeof value.platform !== 'string' || !/^[a-z0-9_]+\/[a-z0-9_]+$/.test(value.platform)) {
    throw apiInputError(400, 'BAD_REQUEST', 'The target platform is invalid.');
  }
  if (value.cpu_profile !== undefined) {
    if (typeof value.cpu_profile !== 'string' || value.cpu_profile.length > 64) {
      throw apiInputError(400, 'BAD_REQUEST', 'The CPU profile is invalid.');
    }
    try { getCpuProfile(value.cpu_profile); }
    catch { throw apiInputError(400, 'BAD_REQUEST', 'The CPU profile is unknown.'); }
  }
  if (!['gcc', 'clang', 'rust'].includes(value.toolchain)) {
    throw apiInputError(400, 'BAD_REQUEST', 'The compiler toolchain is unsupported.');
  }
  if (typeof value.compiler_version !== 'string' || value.compiler_version.length < 1 || value.compiler_version.length > 160) {
    throw apiInputError(400, 'BAD_REQUEST', 'The compiler version is invalid.');
  }
  if (value.include_optional !== undefined && typeof value.include_optional !== 'boolean') {
    throw apiInputError(400, 'BAD_REQUEST', 'include_optional must be a boolean.');
  }

  const report = value.compiler_report;
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      !Array.isArray(report.results) || report.results.length < 1 || report.results.length > 256) {
    throw apiInputError(400, 'BAD_REQUEST', 'The compiler report is missing valid probe results.');
  }
  const seen = new Set();
  for (const entry of report.results) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.profile !== 'string' || typeof entry.toolchain !== 'string' ||
        typeof entry.compiler_version !== 'string' || typeof entry.target !== 'string' ||
        !Array.isArray(entry.args) || typeof entry.supported !== 'boolean' ||
        !Array.isArray(entry.checks) || entry.checks.length < 1 || entry.checks.length > 3) {
      throw apiInputError(400, 'BAD_REQUEST', 'The compiler report contains an invalid probe result.');
    }
    try { getCpuProfile(entry.profile); }
    catch { throw apiInputError(400, 'BAD_REQUEST', 'The compiler report contains an unknown CPU profile.'); }
    if (!['gcc', 'clang', 'rust'].includes(entry.toolchain) ||
        entry.compiler_version.length < 1 || entry.compiler_version.length > 160 ||
        entry.target.length < 1 || entry.target.length > 160 ||
        entry.args.length > 32 ||
        entry.args.some((arg) => typeof arg !== 'string' || arg.length > 256)) {
      throw apiInputError(400, 'BAD_REQUEST', 'The compiler report contains invalid target metadata.');
    }
    const key = entry.profile + ':' + entry.toolchain;
    if (seen.has(key)) throw apiInputError(400, 'BAD_REQUEST', 'The compiler report contains duplicate profile/toolchain results.');
    seen.add(key);
    const expectedLanguages = entry.toolchain === 'rust' ? ['rust'] : ['c', 'c++'];
    const receivedLanguages = entry.checks.map((check) => check?.language);
    if (receivedLanguages.length !== expectedLanguages.length ||
        expectedLanguages.some((language) => !receivedLanguages.includes(language))) {
      throw apiInputError(400, 'BAD_REQUEST', 'The compiler report language probes do not match the selected toolchain.');
    }
    for (const check of entry.checks) {
      if (!check || typeof check !== 'object' || Array.isArray(check) ||
          !['c', 'c++', 'rust'].includes(check.language) ||
          typeof check.supported !== 'boolean' ||
          (check.error !== undefined && (typeof check.error !== 'string' || check.error.length > 4096))) {
        throw apiInputError(400, 'BAD_REQUEST', 'The compiler report contains an invalid language probe.');
      }
    }
  }
  return value;
}

async function prepareApiBuildPlan(input) {
  const catalogue = await loadProductCatalogue();
  const graph = resolveDependencyGraph({
    catalogue,
    product: input.product,
    version: input.version,
    includeOptional: input.include_optional === true,
  });
  const productById = new Map(catalogue.products.map((item) => [item.id, item]));
  const buildContextDigests = new Map();
  for (const node of graph.nodes) {
    const owner = productById.get(node.product);
    const recipe = owner?.versions.find((item) => item.version === node.version)?.data;
    if (recipe?.build_context) {
      const evidence = await inspectBuildContext({
        productRoot: resolve(catalogue.root, owner.directory),
        recipe,
        productId: owner.id,
      });
      buildContextDigests.set(node.key, evidence);
    }
  }
  return createBuildPlan({
    catalogue,
    product: input.product,
    version: input.version,
    platform: input.platform,
    cpuProfile: input.cpu_profile,
    toolchain: input.toolchain,
    compilerVersion: input.compiler_version,
    compilerReport: input.compiler_report,
    buildContextDigests,
    includeOptional: input.include_optional === true,
  });
}

function sendJson(response, status, value, extraHeaders = {}) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(body);
}

function readIntegerParameter(url, name, fallback, minimum, maximum) {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new Error('duplicate');
  if (values.length === 0) return fallback;
  const raw = values[0];
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error('invalid');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('invalid');
  return value;
}

async function handleRequest(request, response, storeDirectory, workspaceDirectory, expectedDigest, imageBuilderImpl) {
  if (!authorized(request, expectedDigest)) {
    request.resume();
    sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' } });
    return;
  }

  if (!['GET', 'POST'].includes(request.method)) {
    request.resume();
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET and the defined POST routes are supported.' } }, { Allow: 'GET, POST' });
    return;
  }

  let url;
  try {
    url = new URL(request.url || '/', 'http://127.0.0.1');
  } catch {
    request.resume();
    sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid request URL.' } });
    return;
  }

  if (url.pathname === '/v1/images') {
    if (request.method !== 'POST') {
      request.resume();
      sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST to generate and build a reference image.' } }, { Allow: 'POST' });
      return;
    }
    if (url.search !== '') {
      request.resume();
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Image requests do not accept query parameters.' } });
      return;
    }
    let input;
    try {
      input = validateImageRequest(await readImageRequestBody(request));
    } catch (error) {
      sendJson(response, error.statusCode || 400, {
        error: { code: error.apiCode || 'BAD_REQUEST', message: error.publicMessage || 'The image request is invalid.' },
      });
      return;
    }

    const catalogue = await loadProductCatalogue();
    const owner = catalogue.products.find((item) => item.id === input.product);
    if (!owner || owner.status === 'invalid') {
      sendJson(response, 422, { error: { code: 'PRODUCT_UNAVAILABLE', message: 'The requested reference product is missing or invalid.' } });
      return;
    }

    const generationId = randomUUID();
    const generationDirectory = join(workspaceDirectory, generationId + '-' + owner.id + '-' + input.cpu_profile);
    let generation;
    try {
      generation = await generateReferenceBuildContext({
        productRoot: resolve(catalogue.root, owner.directory),
        productId: owner.id,
        profileId: input.cpu_profile,
        outputDirectory: generationDirectory,
      });
    } catch {
      sendJson(response, 422, { error: { code: 'GENERATION_FAILED', message: 'The reference Containerfile could not be generated.' } });
      return;
    }

    try {
      const image = await imageBuilderImpl({
        contextDirectory: generation.output_directory,
        tag: input.tag,
        engine: input.engine || 'podman',
        platform: input.platform,
        buildContexts: input.build_contexts,
        target: input.target,
        push: input.push,
        ociArchive: input.oci_archive ? join(workspaceDirectory, generationId + '-' + owner.id + '-' + input.cpu_profile + '.oci.tar') : undefined,
        cwd: workspaceDirectory,
      }, { stdio: 'ignore' });
      sendJson(response, 201, {
        generation: {
          id: generationId,
          product: generation.product,
          cpu_profile: generation.cpu_profile,
          output_directory: generation.output_directory,
          containerfile: generation.containerfile,
          metadata_file: generation.metadata_file,
          generated_containerfile_sha256: generation.generated_containerfile_sha256,
          changed_files: generation.changed_files,
        },
        image,
      });
    } catch (error) {
      sendJson(response, 422, {
        error: { code: 'IMAGE_BUILD_FAILED', message: error.message || 'Reference image build failed.' },
        generation: {
          id: generationId,
          product: generation.product,
          cpu_profile: generation.cpu_profile,
          output_directory: generation.output_directory,
          containerfile: generation.containerfile,
          metadata_file: generation.metadata_file,
          generated_containerfile_sha256: generation.generated_containerfile_sha256,
        },
      });
    }
    return;
  }

  if (url.pathname === '/v1/plans') {
    if (request.method !== 'POST') {
      request.resume();
      sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST to request a build plan.' } }, { Allow: 'POST' });
      return;
    }
    if (url.search !== '') {
      request.resume();
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Plan requests do not accept query parameters.' } });
      return;
    }
    let input;
    try {
      input = validatePlanRequest(await readPlanRequestBody(request));
    } catch (error) {
      sendJson(response, error.statusCode || 400, {
        error: { code: error.apiCode || 'BAD_REQUEST', message: error.publicMessage || 'The plan request is invalid.' },
      });
      return;
    }
    let plan;
    try {
      plan = await prepareApiBuildPlan(input);
    } catch {
      sendJson(response, 422, { error: { code: 'PLAN_REJECTED', message: 'The requested build plan could not be validated.' } });
      return;
    }
    if (plan.status !== 'ready') {
      sendJson(response, 422, { error: { code: 'PLAN_PROVISIONAL', message: 'The dependency graph is provisional and cannot be executed.' }, plan });
      return;
    }
    sendJson(response, 200, { plan });
    return;
  }

  const hasBody = request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0');
  if (hasBody) {
    request.resume();
    sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Request bodies are not supported.' } });
    return;
  }
  request.resume();
  const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
  if (cancelMatch) {
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST to request cancellation.' } }, { Allow: 'POST' });
      return;
    }
    if (url.search !== '') {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Cancellation does not accept query parameters.' } });
      return;
    }
    let jobId;
    try {
      jobId = decodeURIComponent(cancelMatch[1]).toLowerCase();
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    try {
      const cancellation = await requestJobCancellation({ storeDirectory, jobId });
      sendJson(response, cancellation.status === 'requested' ? 202 : 200, { cancellation });
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
        return;
      }
      if (error && error.code === 'FORGE_JOB_CONFLICT') {
        sendJson(response, 409, { error: { code: 'CONFLICT', message: 'The job cannot accept a cancellation request in its current state or process scope.' } });
        return;
      }
      throw error;
    }
    return;
  }

  if (request.method !== 'GET') {
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET is supported for this route.' } }, { Allow: 'GET' });
    return;
  }

  if (url.pathname === '/v1/jobs') {
    let limit;
    let offset;
    try {
      for (const key of url.searchParams.keys()) {
        if (!['limit', 'offset'].includes(key)) throw new Error('unknown');
      }
      limit = readIntegerParameter(url, 'limit', 50, 1, 100);
      offset = readIntegerParameter(url, 'offset', 0, 0, 1000000);
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Use only one valid limit (1–100) and offset (0–1000000).' } });
      return;
    }
    const jobs = await listJobs({ storeDirectory });
    sendJson(response, 200, {
      jobs: jobs.slice(offset, offset + limit),
      pagination: { limit, offset, total: jobs.length },
    });
    return;
  }

  const match = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
  if (match) {
    let jobId;
    try {
      jobId = decodeURIComponent(match[1]).toLowerCase();
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    try {
      const job = await getJob({ storeDirectory, jobId });
      sendJson(response, 200, { job });
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
        return;
      }
      throw error;
    }
    return;
  }

  sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
}

export async function startForgeApiServer({ storeDirectory, workspaceDirectory, token, port = 8765, imageBuilderImpl = buildReferenceImage }) {
  if (typeof storeDirectory !== 'string' || storeDirectory.trim().length === 0) {
    throw new Error('Forge API requires a job store directory');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Forge API port must be an integer from 0 to 65535');
  }
  const expectedDigest = tokenDigest(token);
  const requestedWorkspace = workspaceDirectory === undefined
    ? join(dirname(resolve(storeDirectory)), 'generated')
    : resolve(workspaceDirectory);
  await mkdir(requestedWorkspace, { recursive: true });
  const workspaceInfo = await lstat(requestedWorkspace);
  if (!workspaceInfo.isDirectory() || workspaceInfo.isSymbolicLink()) {
    throw new Error('Forge API workspace must be a real directory, not a symlink');
  }
  const workspaceRoot = await realpath(requestedWorkspace);
  const server = createServer((request, response) => {
    void handleRequest(request, response, storeDirectory, workspaceRoot, expectedDigest, imageBuilderImpl).catch(() => {
      sendJson(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
    });
  });
  server.maxHeadersCount = 32;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      server.off('listening', onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  return server;
}
