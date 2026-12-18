import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { inspectOciArchiveFile } from './oci-archive.js';
import { inspectOciLayerDiffIdsFile } from './oci-layer-verifier.js';

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(label + ' must be a JSON object');
  }
  return value;
}

function safeContextName(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
}

function safeArgument(value, label, maximum = 4096) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum ||
      value.includes(String.fromCharCode(0)) ||
      value.includes(String.fromCharCode(10)) ||
      value.includes(String.fromCharCode(13))) {
    throw new Error(label + ' is invalid');
  }
  return value;
}

/** Find external named contexts used by FROM, COPY/ADD or RUN --mount instructions. */
export function findRequiredNamedBuildContexts(containerfileText, buildArgValues = {}, suppliedContextNames = []) {
  if (typeof containerfileText !== 'string' || containerfileText.includes(String.fromCharCode(0))) {
    throw new Error('Containerfile text is invalid');
  }
  const suppliedContexts = new Set(suppliedContextNames);
  const instructions = [];
  let pending = '';
  for (const line of containerfileText.split(/\r?\n/)) {
    const part = line.trimEnd();
    pending += (pending ? ' ' : '') + part.trim();
    if (/\\$/.test(part)) {
      pending = pending.slice(0, -1).trimEnd();
      continue;
    }
    if (pending) instructions.push(pending);
    pending = '';
  }
  if (pending) instructions.push(pending);

  const stageNames = new Set();
  for (const line of instructions) {
    const match = /^FROM\s+(?:(?:--platform=\S+)\s+)?\S+\s+AS\s+([A-Za-z0-9_.-]+)/i.exec(line);
    if (match) stageNames.add(match[1].toLowerCase());
  }

  const contexts = new Set();
  const declaredFromStages = new Set();
  for (const line of instructions) {
    const from = /^FROM\s+(?:(?:--platform=\S+)\s+)?(\S+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?/i.exec(line);
    if (from) {
      let source = from[1];
      const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(source);
      if (variable) source = buildArgValues[variable[1] || variable[2]];

      if (typeof source === 'string' &&
          suppliedContexts.has(source) &&
          !declaredFromStages.has(source.toLowerCase())) {
        contexts.add(source);
      }
      if (from[2]) declaredFromStages.add(from[2].toLowerCase());
    }

    const copyPattern = /^(?:COPY|ADD)\s+.*?--from(?:=|\s+)([A-Za-z0-9_.-]+)/i;
    const copy = copyPattern.exec(line);
    if (copy && !stageNames.has(copy[1].toLowerCase())) contexts.add(copy[1]);

    for (const mount of line.matchAll(/--mount=[^\s]*\bfrom=([A-Za-z0-9_.-]+)/gi)) {
      if (!stageNames.has(mount[1].toLowerCase())) contexts.add(mount[1]);
    }
  }
  return [...contexts].sort((a, b) => a.localeCompare(b));
}

async function normalizeBuildContext(value, cwd, name) {
  safeArgument(value, 'Build context "' + name + '"');
  if (value.startsWith('docker-image://')) {
    if (value.length <= 'docker-image://'.length || /[\s\u0000-\u001f]/.test(value)) throw new Error('Build image context "' + name + '" is invalid');
    return value;
  }
  if (value.startsWith('oci-layout://')) {
    if (value.length <= 'oci-layout://'.length || /[\s\u0000-\u001f]/.test(value)) throw new Error('OCI layout context "' + name + '" is invalid');
    return value;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    throw new Error('Build context "' + name + '" uses an unsupported URI scheme; use docker-image://, oci-layout://, or a local directory');
  }
  const candidate = isAbsolute(value) ? value : resolve(cwd, value);
  const info = await lstat(candidate);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Local build context "' + name + '" must be an existing real directory');
  }
  return await realpath(candidate);
}

async function normalizeOciArchivePath(value, cwd) {
  safeArgument(value, 'OCI archive path');
  if (value.includes(',')) throw new Error('OCI archive path must not contain a comma');
  const candidate = resolve(cwd, value);
  const parent = dirname(candidate);
  let parentInfo;
  try {
    parentInfo = await lstat(parent);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('OCI archive parent must be an existing real directory');
    throw error;
  }
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
    throw new Error('OCI archive parent must be an existing real directory');
  }
  const output = join(await realpath(parent), basename(candidate));
  try {
    await lstat(output);
    throw new Error('OCI archive output already exists: ' + output);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return output;
}

/** Gzip an OCI layout TAR without buffering the archive in memory. */
export async function compressOciArchiveFile(sourcePath, targetPath) {
  const output = createWriteStream(targetPath, { flags: 'wx', mode: 0o600 });
  let created = false;
  output.once('open', () => { created = true; });
  try {
    await pipeline(createReadStream(sourcePath), createGzip(), output);
    const info = await lstat(targetPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Compressed OCI archive output is not a regular file');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(targetPath)) hash.update(chunk);
    return { archive_size: info.size, archive_sha256: hash.digest('hex') };
  } catch (error) {
    if (created) await rm(targetPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** Prepare a shell-free Podman or Docker Buildx invocation from a generated reference context. */
export async function prepareReferenceImageBuild({
  contextDirectory,
  tag,
  platform = 'linux/amd64',
  buildContexts = {},
  buildArgs = [],
  target,
  push = false,
  ociArchive,
  cwd = process.cwd(),
  engine = 'buildx',
}) {
  safeArgument(tag, 'Image tag', 255);
  if (!['podman', 'buildx'].includes(engine)) throw new Error('Image engine must be podman or buildx');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(tag)) {
    throw new Error('Image tag contains unsupported characters');
  }
  if (platform !== 'linux/amd64') {
    throw new Error('The current CPU-profile catalogue supports only linux/amd64 image builds');
  }
  if (typeof push !== 'boolean') throw new Error('Image push selection must be a boolean');
  if (push && ociArchive !== undefined) throw new Error('Choose either --push or --oci-archive, not both');
  if (target !== undefined) {
    safeArgument(target, 'Build target', 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target)) throw new Error('Build target contains unsupported characters');
  }

  const normalizedBuildArgs = [];
  const buildArgNames = new Set();
  if (!Array.isArray(buildArgs)) throw new Error('Build arguments must be an array');
  for (const value of buildArgs) {
    safeArgument(value, 'Build argument');
    const separator = value.indexOf('=');
    const name = separator < 0 ? '' : value.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error('Build argument must use NAME=VALUE syntax with a valid name');
    }
    if (buildArgNames.has(name)) throw new Error('Duplicate build argument: ' + name);
    buildArgNames.add(name);
    normalizedBuildArgs.push(value);
  }

  const requestedContext = resolve(contextDirectory);
  const rootInfo = await lstat(requestedContext);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error('Image build context must be an existing real directory');
  }
  const contextRoot = await realpath(requestedContext);
  const containerfilePath = join(contextRoot, 'Containerfile');
  const containerfileInfo = await lstat(containerfilePath);
  if (!containerfileInfo.isFile() || containerfileInfo.isSymbolicLink()) {
    throw new Error('Image build context must contain a regular Containerfile');
  }
  const containerfileText = await readFile(containerfilePath, 'utf8');
  const supplied = assertPlainObject(buildContexts, 'Named build contexts');
  const buildArgValues = Object.fromEntries(normalizedBuildArgs.map((value) => {
    const separator = value.indexOf('=');
    return [value.slice(0, separator), value.slice(separator + 1)];
  }));
  const requiredContexts = findRequiredNamedBuildContexts(
    containerfileText,
    buildArgValues,
    Object.keys(supplied),
  );
  const archivePath = ociArchive === undefined ? null : await normalizeOciArchivePath(ociArchive, cwd);
  const compressArchive = Boolean(archivePath && archivePath.endsWith('.tar.gz'));
  const archiveBuildPath = compressArchive
    ? join(dirname(archivePath), '.' + basename(archivePath) + '.' + randomUUID() + '.tar')
    : archivePath;

  const normalizedContexts = {};
  for (const [name, value] of Object.entries(supplied)) {
    if (!safeContextName(name)) throw new Error('Invalid named build context: ' + name);
    normalizedContexts[name] = await normalizeBuildContext(value, cwd, name);
  }
  const missing = requiredContexts.filter((name) => !Object.hasOwn(normalizedContexts, name));
  if (missing.length) {
    throw new Error('Missing named build context(s): ' + missing.join(', '));
  }
  const unused = Object.keys(normalizedContexts).filter((name) => !requiredContexts.includes(name));
  if (unused.length) {
    throw new Error('Unused named build context(s): ' + unused.sort().join(', '));
  }
  if (engine === 'podman' && Object.values(normalizedContexts).some((value) => value.startsWith('oci-layout://'))) {
    throw new Error('Podman named build contexts currently support local directories and container images, not oci-layout:// references');
  }

  let command;
  let args;
  let followUp = [];
  let failureLabel;
  let startLabel;
  if (engine === 'buildx') {
    command = 'docker';
    args = [
      'buildx', 'build',
      '--file', containerfilePath,
      '--platform', platform,
      '--tag', tag,
      '--progress=plain',
    ];
    for (const value of normalizedBuildArgs) args.push('--build-arg', value);
    if (target) args.push('--target', target);
    for (const name of requiredContexts) args.push('--build-context', name + '=' + normalizedContexts[name]);
    if (archivePath) {
      args.push('--output', 'type=oci,dest=' + archiveBuildPath + ',name=' + tag + ',compression=gzip');
    } else {
      args.push(push ? '--push' : '--load');
    }
    args.push(contextRoot);
    failureLabel = 'Docker Buildx image build';
    startLabel = 'Docker Buildx';
  } else {
    command = 'podman';
    args = [
      'build', '--format', 'oci',
      '--file', containerfilePath,
      '--platform', platform,
      '--tag', tag,
    ];
    for (const value of normalizedBuildArgs) args.push('--build-arg', value);
    if (target) args.push('--target', target);
    for (const name of requiredContexts) args.push('--build-context', name + '=' + normalizedContexts[name]);
    args.push(contextRoot);
    failureLabel = 'Podman image build';
    startLabel = 'Podman';
    if (archivePath) {
      followUp.push({
        command: 'podman',
        args: ['save', '--format', 'oci-archive', '--output', archiveBuildPath, tag],
        failure_label: 'Podman OCI archive export',
        start_label: 'Podman',
      });
    } else if (push) {
      followUp.push({
        command: 'podman',
        args: ['push', '--format', 'oci', tag],
        failure_label: 'Podman image push',
        start_label: 'Podman',
      });
    }
  }

  return {
    engine,
    command,
    args,
    follow_up: followUp,
    failure_label: failureLabel,
    start_label: startLabel,
    context_directory: contextRoot,
    containerfile: containerfilePath,
    tag,
    platform,
    build_args: normalizedBuildArgs,
    target: target || null,
    output_mode: archivePath ? 'oci-archive' : push ? 'push' : 'load',
    oci_archive: archivePath,
    oci_archive_source: archiveBuildPath,
    oci_archive_compression: compressArchive ? 'gzip' : 'none',
    required_build_contexts: requiredContexts,
    build_contexts: normalizedContexts,
  };
}

async function removeIncompleteOciArchive(invocation) {
  if (invocation.output_mode !== 'oci-archive') return;
  const paths = new Set([
    invocation.oci_archive_source,
    invocation.oci_archive_compression === 'gzip' ? null : invocation.oci_archive,
  ]);
  await Promise.all([...paths].filter((path) => typeof path === 'string').map((path) => rm(path, { force: true }).catch(() => {})));
}

/** Run Podman or Docker Buildx without a shell; outputs are verified before success. */
export async function executeReferenceImageBuild(invocation, {
  spawnImpl = spawn,
  stdio = ['inherit', 2, 2],
  signal,
} = {}) {
  if (!invocation || !['podman', 'docker'].includes(invocation.command) ||
      !Array.isArray(invocation.args) || invocation.args.some((value) => typeof value !== 'string') ||
      typeof invocation.context_directory !== 'string' ||
      (invocation.follow_up !== undefined && !Array.isArray(invocation.follow_up))) {
    throw new Error('Invalid reference image build invocation');
  }
  if (signal?.aborted) throw Object.assign(new Error('Image build was cancelled'), { name: 'AbortError' });
  if (signal !== undefined && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw new Error('Image build cancellation signal must be an AbortSignal');
  }

  const steps = [{
    command: invocation.command,
    args: invocation.args,
    failure_label: invocation.failure_label || (invocation.command === 'podman' ? 'Podman image build' : 'Docker Buildx image build'),
    start_label: invocation.start_label || (invocation.command === 'podman' ? 'Podman' : 'Docker Buildx'),
  }, ...(invocation.follow_up || [])];

  const runStep = async (step) => {
    if (!step || !['podman', 'docker'].includes(step.command) ||
        !Array.isArray(step.args) || step.args.some((value) => typeof value !== 'string') ||
        typeof step.failure_label !== 'string' || typeof step.start_label !== 'string') {
      throw new Error('Invalid reference image build follow-up command');
    }
    if (signal?.aborted) throw Object.assign(new Error('Image build was cancelled'), { name: 'AbortError' });
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawnImpl(step.command, step.args, {
        cwd: invocation.context_directory,
        stdio,
        shell: false,
        windowsHide: true,
      });
      let settled = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      };
      const onAbort = () => {
        child.kill('SIGTERM');
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => finish(rejectPromise, new Error('Unable to start ' + step.start_label + ': ' + error.message)));
      child.once('close', (code, processSignal) => {
        if (signal?.aborted) {
          finish(rejectPromise, Object.assign(new Error('Image build was cancelled'), { name: 'AbortError' }));
        } else if (code === 0) {
          finish(resolvePromise);
        } else {
          const detail = processSignal ? ' (signal ' + processSignal + ')' : ' (exit code ' + code + ')';
          finish(rejectPromise, new Error(step.failure_label + ' failed' + detail));
        }
      });
    });
  };

  try {
    for (const step of steps) await runStep(step);
  } catch (error) {
    await removeIncompleteOciArchive(invocation);
    throw error;
  }

  const result = {
    status: 'built',
    engine: invocation.engine || (invocation.command === 'podman' ? 'podman' : 'buildx'),
    tag: invocation.tag,
    platform: invocation.platform,
    output_mode: invocation.output_mode,
    containerfile: invocation.containerfile,
    required_build_contexts: invocation.required_build_contexts,
    build_contexts: invocation.build_contexts,
  };
  if (invocation.output_mode === 'oci-archive') {
    if (typeof invocation.oci_archive !== 'string') throw new Error('OCI archive output path is missing from the build invocation');
    try {
      const sourcePath = invocation.oci_archive_source || invocation.oci_archive;
      const file = await lstat(sourcePath);
      if (!file.isFile() || file.isSymbolicLink()) throw new Error('OCI archive build output is not a regular file');
      const archive = await inspectOciArchiveFile(sourcePath);
      const layers = await inspectOciLayerDiffIdsFile(sourcePath);
      if (!layers.images.length || layers.images.some((image) => image.os !== 'linux' || image.architecture !== 'amd64')) {
        throw new Error('OCI archive image platform does not match linux/amd64');
      }
      let exportedSize = archive.archive_size;
      let exportedSha256 = archive.archive_sha256;
      if (invocation.oci_archive_compression === 'gzip') {
        const compressed = await compressOciArchiveFile(sourcePath, invocation.oci_archive);
        exportedSize = compressed.archive_size;
        exportedSha256 = compressed.archive_sha256;
        await rm(sourcePath, { force: true }).catch(() => {});
      }
      result.oci_archive = invocation.oci_archive;
      result.archive = {
        format: archive.format,
        compression: invocation.oci_archive_compression || 'none',
        archive_size: exportedSize,
        archive_sha256: exportedSha256,
        ...(invocation.oci_archive_compression === 'gzip' ? {
          uncompressed_archive_size: archive.archive_size,
          uncompressed_archive_sha256: archive.archive_sha256,
        } : {}),
        manifest_count: archive.manifest_count,
        file_count: archive.file_count,
        image_count: layers.image_count,
        verified_layer_count: layers.verified_layer_count,
      };
    } catch (error) {
      await removeIncompleteOciArchive(invocation);
      throw new Error('OCI archive verification failed: ' + error.message);
    }
  }
  return result;
}

export async function buildReferenceImage(options, executionOptions = {}) {
  const invocation = await prepareReferenceImageBuild(options);
  const result = await executeReferenceImageBuild(invocation, executionOptions);
  return { ...result, command: invocation.command, args: invocation.args, follow_up: invocation.follow_up };
}
