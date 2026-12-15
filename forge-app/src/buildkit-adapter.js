import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectOciArchiveFile } from './oci-archive.js';
import { inspectOciRootfsFile } from './oci-layer-verifier.js';

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function assertManifestPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || isAbsolute(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(`Unsafe build-context manifest path: ${value}`);
  return value;
}

async function readRegularFile(root, relativePath) {
  const safePath = assertManifestPath(relativePath);
  let current = root;
  for (const segment of safePath.split('/')) {
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`Build context snapshot contains a symlink: ${safePath}`);
    if (current !== join(root, safePath) && !info.isDirectory()) throw new Error(`Build context path parent is not a directory: ${safePath}`);
  }
  const info = await lstat(current);
  if (!info.isFile()) throw new Error(`Build context entry is not a regular file: ${safePath}`);
  return { bytes: await readFile(current), info };
}

async function verifySnapshot(contextDirectory, node) {
  const root = resolve(contextDirectory);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Build context snapshot must be a real directory');
  const metadataFile = await readRegularFile(root, 'forge-build-context.json');
  const metadata = JSON.parse(metadataFile.bytes.toString('utf8'));
  if (metadata.schema_version !== 1 || !Array.isArray(metadata.files) || !/^[a-f0-9]{64}$/.test(metadata.context_digest || '')) throw new Error('Invalid Forge build-context metadata');
  const manifest = [...metadata.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const entry of manifest) {
    const { bytes, info } = await readRegularFile(root, entry.path);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const mode = (info.mode & 0o777).toString(8).padStart(3, '0');
    if (bytes.length !== entry.size || digest !== entry.sha256 || mode !== entry.mode) throw new Error(`Build context snapshot integrity check failed: ${entry.path}`);
  }
  const contextDigest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  if (contextDigest !== metadata.context_digest) throw new Error('Build context snapshot digest does not match its file manifest');
  const containerfile = assertManifestPath(metadata.containerfile);
  const containerfileEntry = manifest.find((entry) => entry.path === containerfile);
  if (!containerfileEntry || containerfileEntry.sha256 !== metadata.containerfile_sha256) throw new Error('Containerfile hash is missing or inconsistent in build-context metadata');
  if (metadata.product !== node.product || metadata.upstream_version !== node.upstream_version || metadata.recipe_revision !== node.recipe_revision) throw new Error('Build context snapshot does not match the selected product recipe');
  if (node.build_context?.context_digest !== metadata.context_digest || node.build_context?.containerfile_sha256 !== metadata.containerfile_sha256) throw new Error('Build context snapshot does not match the planned build identity');
  const argsFile = await readRegularFile(root, 'forge-build-args.json');
  const args = JSON.parse(argsFile.bytes.toString('utf8'));
  if (canonicalJson(args) !== canonicalJson(node.build_arguments)) throw new Error('Rendered build arguments do not match the selected build plan');
  if (args.context_digest !== metadata.context_digest || args.containerfile_sha256 !== metadata.containerfile_sha256) throw new Error('Rendered build arguments refer to a different build context');
  if (!args.build_args || typeof args.build_args !== 'object' || Array.isArray(args.build_args)) throw new Error('Rendered build arguments are invalid');
  for (const [name, value] of Object.entries(args.build_args)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.includes(String.fromCharCode(0)) || value.includes(String.fromCharCode(10)) || value.includes(String.fromCharCode(13))) throw new Error(`Unsafe rendered build argument: ${name}`);
    if (!metadata.declared_build_args.includes(name)) throw new Error(`Rendered build argument is not declared by the Containerfile: ${name}`);
  }
  return { root, metadata, args };
}

/** Create a shell-free BuildKit invocation for one fully-ready standalone plan. */
export async function createBuildKitInvocation({ plan, node, contextDirectory, outputFile, driver = 'buildctl', builder }) {
  if (!plan || plan.status !== 'ready') throw new Error('BuildKit requires a ready build plan');
  if (!Array.isArray(plan.build_order) || plan.build_order.length !== 1) throw new Error('BuildKit adapter currently supports standalone products only');
  const planned = plan.build_order[0];
  if (!node || canonicalJson(node) !== canonicalJson(planned)) throw new Error('Selected build node does not exactly match the supplied build plan');
  if (!['oci-image', 'provider'].includes(node.artifact_kind)) throw new Error(`BuildKit OCI exporter does not support artifact kind: ${node.artifact_kind}`);
  if (!['buildctl', 'buildx'].includes(driver)) throw new Error(`Unsupported BuildKit driver: ${driver}`);
  if (builder !== undefined && (driver !== 'buildx' || typeof builder !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(builder))) throw new Error('A valid --builder name is supported only with the buildx driver');
  const context = await verifySnapshot(contextDirectory, node);
  const output = resolve(outputFile);
  if (output.includes(',')) throw new Error('OCI output path must not contain a comma');
  const outputParent = await lstat(dirname(output));
  if (!outputParent.isDirectory() || outputParent.isSymbolicLink()) throw new Error('OCI output parent must be an existing real directory');
  if (isWithin(context.root, output)) throw new Error('OCI output must be outside the build context');
  try { await lstat(output); throw new Error(`Refusing to overwrite existing OCI output: ${output}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const args = [];
  if (driver === 'buildctl') {
    args.push('build', '--frontend', 'dockerfile.v0', '--local', `context=${context.root}`, '--local', `dockerfile=${context.root}`, '--opt', `filename=${context.metadata.containerfile}`, '--opt', `platform=${node.platform}`);
    for (const [name, value] of Object.entries(context.args.build_args).sort(([a], [b]) => a.localeCompare(b))) args.push('--opt', `build-arg:${name}=${value}`);
    args.push('--output', `type=oci,dest=${output}`);
  } else {
    args.push('buildx', 'build', '--platform', node.platform, '--file', join(context.root, context.metadata.containerfile), '--output', `type=oci,dest=${output}`, '--progress=plain');
    if (builder) args.push('--builder', builder);
    for (const [name, value] of Object.entries(context.args.build_args).sort(([a], [b]) => a.localeCompare(b))) args.push('--build-arg', `${name}=${value}`);
    args.push(context.root);
  }
  return { driver, command: driver === 'buildctl' ? 'buildctl' : 'docker', args, contextDirectory: context.root, outputFile: output, buildIdentity: node.build_identity, artifactKind: node.artifact_kind, artifactInterfaces: node.artifact_interfaces || null };
}

/** Execute only an invocation explicitly requested by the caller. */
export async function executeBuildKitInvocation(invocation, { spawnImpl = spawn, inspectArchiveImpl = inspectOciArchiveFile, inspectRootfsImpl = inspectOciRootfsFile } = {}) {
  if (!invocation || !['buildctl', 'docker'].includes(invocation.command) || !Array.isArray(invocation.args)) throw new Error('Invalid BuildKit invocation');
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl(invocation.command, invocation.args, { cwd: invocation.contextDirectory, stdio: 'inherit', shell: false, windowsHide: true });
    child.once('error', rejectPromise);
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error('BuildKit command failed' + (signal ? ' with signal ' + signal : ' with exit code ' + code)));
    });
  });
  let info;
  try { info = await lstat(invocation.outputFile); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('BuildKit reported success but did not produce an OCI archive'); throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error('BuildKit reported success but did not produce a non-empty OCI archive');
  const provides = invocation.artifactInterfaces?.provides || [];
  const requiredHeaders = [...new Set(provides.flatMap((item) => item.headers || []))].sort();
  const requiredSonames = [...new Set(provides.flatMap((item) => (item.libraries || []).map((library) => library.soname).filter(Boolean)))].sort();
  let inspection, rootfs;
  if (requiredHeaders.length || requiredSonames.length) {
    rootfs = await inspectRootfsImpl(invocation.outputFile, { requiredHeaders, requiredSonames });
    const invalid = (rootfs.images || []).filter((image) => !image.requirements?.valid);
    if (!rootfs.images?.length || invalid.length) {
      throw new Error('Built OCI artifact does not satisfy its declared filesystem interfaces: ' + JSON.stringify(invalid.map((image) => image.requirements)));
    }
    inspection = { image_count: rootfs.image_count, verified_layer_count: rootfs.verified_layer_count };
  } else {
    inspection = await inspectArchiveImpl(invocation.outputFile);
  }
  return { output_file: invocation.outputFile, size: info.size, build_identity: invocation.buildIdentity, artifact_kind: invocation.artifactKind, oci: inspection, ...(rootfs ? { rootfs } : {}) };
}
