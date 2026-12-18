import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve, join, sep, dirname, basename } from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { loadProductCatalogue } from './catalogue.js';
import { getCpuProfile } from './cpu-profiles.js';
import { generateReferenceBuildContext } from './reference-containerfile.js';
import { buildReferenceImage } from './reference-image-builder.js';

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,512}$/;

async function resolveThroughExistingAncestors(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await resolveThroughExistingAncestors(parent), basename(path));
  }
}
const MAX_IMAGE_BODY_BYTES = 64 * 1024;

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
  return Boolean(match && timingSafeEqual(actualDigest, expectedDigest));
}

function apiInputError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.apiCode = code;
  error.publicMessage = message;
  return error;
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
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw apiInputError(400, 'BAD_REQUEST', 'The image request body must contain valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw apiInputError(400, 'BAD_REQUEST', 'The image request body must be a JSON object.');
  }
  return value;
}

function validateImageRequest(value) {
  const allowed = new Set([
    'product', 'cpu_profile', 'tag', 'engine', 'platform',
    'build_contexts', 'target', 'push', 'oci_archive',
  ]);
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
  try {
    getCpuProfile(profile);
  } catch {
    throw apiInputError(400, 'BAD_REQUEST', 'The CPU profile is unknown.');
  }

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

function sendJson(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function handleImageRequest(request, response, workspaceDirectory, expectedDigest, imageBuilderImpl) {
  if (!authorized(request, expectedDigest)) {
    request.resume();
    sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' } });
    return;
  }
  if (request.method !== 'POST') {
    request.resume();
    response.setHeader('Allow', 'POST');
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST to generate and build a reference image.' } });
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
  if (url.pathname !== '/v1/images') {
    request.resume();
    sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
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
      productsRoot: catalogue.root,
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
      engine: input.engine,
      platform: input.platform,
      buildContexts: input.build_contexts,
      target: input.target,
      push: input.push,
      ociArchive: input.oci_archive
        ? join(workspaceDirectory, generationId + '-' + owner.id + '-' + input.cpu_profile + '.oci.tar.gz')
        : undefined,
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
}

export async function startForgeApiServer({
  workspaceDirectory = resolve(process.cwd(), 'forge-output', 'generated'),
  token,
  port = 8765,
  imageBuilderImpl = buildReferenceImage,
}) {
  if (typeof workspaceDirectory !== 'string' || workspaceDirectory.trim().length === 0) {
    throw new Error('Forge API requires a workspace directory');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Forge API port must be an integer from 0 to 65535');
  }
  const expectedDigest = tokenDigest(token);
  const catalogue = await loadProductCatalogue();
  const sourceProductsRoot = await realpath(catalogue.root);
  const requestedWorkspace = resolve(workspaceDirectory);
  try {
    const requestedInfo = await lstat(requestedWorkspace);
    if (requestedInfo.isSymbolicLink()) {
      throw new Error('Forge API workspace must be a real directory, not a symlink');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const workspacePath = await resolveThroughExistingAncestors(requestedWorkspace);
  if (workspacePath === sourceProductsRoot || workspacePath.startsWith(sourceProductsRoot + sep)) {
    throw new Error('Forge API workspace must be outside the source products directory');
  }
  await mkdir(workspacePath, { recursive: true });
  const workspaceInfo = await lstat(workspacePath);
  if (!workspaceInfo.isDirectory() || workspaceInfo.isSymbolicLink()) {
    throw new Error('Forge API workspace must be a real directory, not a symlink');
  }
  const workspaceRoot = await realpath(workspacePath);
  if (workspaceRoot === sourceProductsRoot || workspaceRoot.startsWith(sourceProductsRoot + sep)) {
    throw new Error('Forge API workspace must be outside the source products directory');
  }
  const server = createServer((request, response) => {
    void handleImageRequest(request, response, workspaceRoot, expectedDigest, imageBuilderImpl).catch(() => {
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
