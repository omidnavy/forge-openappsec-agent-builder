import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectOciArchiveFile, materializeOciLayoutArchive, verifyOciLayoutDirectory } from './oci-archive.js';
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
  const containerfileFile = await readRegularFile(root, containerfile);
  const argsFile = await readRegularFile(root, 'forge-build-args.json');
  const args = JSON.parse(argsFile.bytes.toString('utf8'));
  if (canonicalJson(args) !== canonicalJson(node.build_arguments)) throw new Error('Rendered build arguments do not match the selected build plan');
  if (args.context_digest !== metadata.context_digest || args.containerfile_sha256 !== metadata.containerfile_sha256) throw new Error('Rendered build arguments refer to a different build context');
  if (!args.build_args || typeof args.build_args !== 'object' || Array.isArray(args.build_args)) throw new Error('Rendered build arguments are invalid');
  for (const [name, value] of Object.entries(args.build_args)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.includes(String.fromCharCode(0)) || value.includes(String.fromCharCode(10)) || value.includes(String.fromCharCode(13))) throw new Error(`Unsafe rendered build argument: ${name}`);
    if (!metadata.declared_build_args.includes(name)) throw new Error(`Rendered build argument is not declared by the Containerfile: ${name}`);
  }
  return { root, metadata, args, containerfileText: containerfileFile.bytes.toString('utf8') };
}


function containerfileReferencesContext(containerfileText, alias) {
  for (const rawLine of containerfileText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const from = line.match(/^FROM\s+(?:--platform=\S+\s+)?([^\s]+)/i);
    if (from?.[1] === alias) return true;
    const fromFlag = line.match(/--from(?:=|\s+)([^\s]+)/i);
    if (fromFlag?.[1] === alias) return true;
    const mount = line.match(/(?:^|[, \t])from=([^, \s]+)/i);
    if (mount?.[1] === alias) return true;
  }
  return false;
}

/**
 * Resolve the final artifact identity after actual dependency OCI manifests
 * are known. A plan identity captures declared inputs; this identity also
 * captures the exact provider outputs handed to BuildKit.
 */
export function resolveArtifactBuildIdentity(node, dependencyArtifacts = {}, builderEvidence = null) {
  const dependencies = node.dependencies || [];
  const resolved = dependencies.map((dependency) => {
    const alias = dependency.build_context;
    if (typeof alias !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(alias)) {
      throw new Error(`Dependency ${dependency.product}@${dependency.version} must declare a valid build_context alias before BuildKit handoff`);
    }
    const artifact = dependencyArtifacts[alias];
    if (!artifact || artifact.product !== dependency.product || artifact.upstream_version !== dependency.version || artifact.planned_build_identity !== dependency.build_identity) {
      throw new Error(`Missing or mismatched built dependency artifact for named context "${alias}"`);
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(artifact.manifest_digest || '') || !/^[a-f0-9]{64}$/.test(artifact.layout_digest || '') || !/^[a-f0-9]{64}$/.test(artifact.build_identity || '')) {
      throw new Error(`Dependency artifact "${alias}" has invalid digest or identity evidence`);
    }
    return {
      alias,
      product: artifact.product,
      upstream_version: artifact.upstream_version,
      planned_build_identity: artifact.planned_build_identity,
      build_identity: artifact.build_identity,
      manifest_digest: artifact.manifest_digest,
      layout_digest: artifact.layout_digest,
    };
  }).sort((a, b) => a.alias.localeCompare(b.alias));
  const supplied = Object.keys(dependencyArtifacts).sort();
  const expected = resolved.map((item) => item.alias).sort();
  if (canonicalJson(supplied) !== canonicalJson(expected)) throw new Error('Unexpected or duplicate dependency artifact contexts were supplied');
  if (builderEvidence !== null && (!builderEvidence || builderEvidence.schema_version !== 1 ||
      !['buildctl', 'buildx'].includes(builderEvidence.driver) ||
      typeof builderEvidence.client_version !== 'string' || !builderEvidence.client_version ||
      typeof builderEvidence.builder_driver !== 'string' || !builderEvidence.builder_driver ||
      !Array.isArray(builderEvidence.buildkit_versions) || builderEvidence.buildkit_versions.length === 0 ||
      !Number.isInteger(builderEvidence.worker_count) || builderEvidence.worker_count < 1 ||
      !Array.isArray(builderEvidence.worker_platforms) || builderEvidence.worker_platforms.length === 0 ||
      !/^[a-f0-9]{64}$/.test(builderEvidence.worker_configuration_sha256 || ''))) {
    throw new Error('Invalid or incomplete BuildKit builder evidence for resolved build identity');
  }
  if (resolved.length === 0 && builderEvidence === null) return node.build_identity;
  return createHash('sha256').update(canonicalJson({
    planned_build_identity: node.build_identity,
    dependency_artifacts: resolved,
    ...(builderEvidence ? { builder_evidence: builderEvidence } : {}),
  })).digest('hex');
}

/** Create a shell-free BuildKit invocation with digest-pinned OCI named contexts. */
export async function createBuildKitInvocation({
  plan, node, contextDirectory, outputFile, driver = 'buildctl', builder,
  dependencyArtifacts = {}, layoutDirectory, builderEvidence = null,
}) {
  if (!plan || plan.status !== 'ready') throw new Error('BuildKit requires a ready build plan');
  if (!Array.isArray(plan.build_order) || plan.build_order.length === 0) throw new Error('BuildKit requires a non-empty build plan');
  const planned = plan.build_order.find((candidate) => candidate.build_identity === node?.build_identity);
  if (!node || !planned || canonicalJson(node) !== canonicalJson(planned)) throw new Error('Selected build node does not exactly match the supplied build plan');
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

  const dependencyRecords = [];
  const aliases = new Set();
  for (const dependency of node.dependencies || []) {
    const alias = dependency.build_context;
    if (typeof alias !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(alias)) {
      throw new Error(`Dependency ${dependency.product}@${dependency.version} must declare a valid build_context alias before BuildKit handoff`);
    }
    if (aliases.has(alias)) throw new Error(`Duplicate BuildKit dependency context alias: ${alias}`);
    aliases.add(alias);
    const plannedDependency = plan.build_order.find((candidate) => candidate.product === dependency.product && candidate.upstream_version === dependency.version && candidate.build_identity === dependency.build_identity);
    if (!plannedDependency) throw new Error(`Dependency ${dependency.product}@${dependency.version} is not present in the selected build plan`);
    if (!containerfileReferencesContext(context.containerfileText, alias)) throw new Error('Containerfile does not reference declared dependency context: ' + alias);
    const artifact = dependencyArtifacts[alias];
    if (!artifact || artifact.product !== dependency.product || artifact.upstream_version !== dependency.version || artifact.planned_build_identity !== dependency.build_identity) {
      throw new Error(`Missing or mismatched built dependency artifact for named context "${alias}"`);
    }
    if (!['oci-image', 'provider'].includes(artifact.artifact_kind) || artifact.artifact_kind !== plannedDependency.artifact_kind) throw new Error(`Dependency "${alias}" is not the planned OCI-compatible provider artifact`);
    const verifiedLayout = await verifyOciLayoutDirectory(artifact.layout_directory, {
      manifestDigest: artifact.manifest_digest,
      layoutDigest: artifact.layout_digest,
    });
    dependencyRecords.push({ alias, ...artifact, ...verifiedLayout });
  }
  const resolvedBuildIdentity = resolveArtifactBuildIdentity(node, dependencyArtifacts, builderEvidence);
  if (layoutDirectory !== undefined) {
    const layout = resolve(layoutDirectory);
    if (layout.includes(',')) throw new Error('OCI layout output path must not contain a comma');
    if (isWithin(context.root, layout) || isWithin(layout, output) || isWithin(output, layout)) throw new Error('OCI layout output must be separate from the build context and archive output');
    try { await lstat(layout); throw new Error(`Refusing to overwrite existing OCI layout output: ${layout}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  const args = [];
  const sourceDateEpoch = node.source_date_epoch;
  if (sourceDateEpoch !== null && sourceDateEpoch !== undefined && (!Number.isSafeInteger(sourceDateEpoch) || sourceDateEpoch < 0)) {
    throw new Error('Recipe source_date_epoch must be a non-negative safe integer');
  }
  const outputSpec = 'type=oci,dest=' + output + (sourceDateEpoch === null || sourceDateEpoch === undefined ? '' : ',rewrite-timestamp=true');
  if (driver === 'buildctl') {
    args.push('build', '--frontend', 'dockerfile.v0', '--local', `context=${context.root}`, '--local', `dockerfile=${context.root}`, '--opt', `filename=${context.metadata.containerfile}`, '--opt', `platform=${node.platform}`);
    for (const [name, value] of Object.entries(context.args.build_args).sort(([a], [b]) => a.localeCompare(b))) args.push('--opt', `build-arg:${name}=${value}`);
    if (sourceDateEpoch !== null && sourceDateEpoch !== undefined) args.push('--opt', `build-arg:SOURCE_DATE_EPOCH=${sourceDateEpoch}`);
    for (const artifact of dependencyRecords) {
      args.push('--oci-layout', `${artifact.alias}=${artifact.layout_directory}`);
      args.push('--opt', `context:${artifact.alias}=oci-layout://${artifact.alias}@${artifact.manifest_digest}`);
    }
    args.push('--output', outputSpec);
  } else {
    args.push('buildx', 'build', '--platform', node.platform, '--file', join(context.root, context.metadata.containerfile), '--output', outputSpec, '--progress=plain', '--provenance=false');
    if (builder) args.push('--builder', builder);
    for (const [name, value] of Object.entries(context.args.build_args).sort(([a], [b]) => a.localeCompare(b))) args.push('--build-arg', `${name}=${value}`);
    if (sourceDateEpoch !== null && sourceDateEpoch !== undefined) args.push('--build-arg', `SOURCE_DATE_EPOCH=${sourceDateEpoch}`);
    for (const artifact of dependencyRecords) args.push('--build-context', `${artifact.alias}=oci-layout://${encodeURI(artifact.layout_directory)}@${artifact.manifest_digest}`);
    args.push(context.root);
  }
  return {
    driver, command: driver === 'buildctl' ? 'buildctl' : 'docker', args,
    contextDirectory: context.root, outputFile: output,
    layoutDirectory: layoutDirectory ? resolve(layoutDirectory) : null,
    buildIdentity: resolvedBuildIdentity, plannedBuildIdentity: node.build_identity,
    builderEvidence,
    artifactKind: node.artifact_kind, artifactInterfaces: node.artifact_interfaces || null,
    expectedProducer: node.artifact_interfaces ? { toolchain: node.toolchain, cpu_profile: node.cpu_profile, compiler_args: node.compiler_args } : null,
    dependencyArtifacts: dependencyRecords,
  };
}

/** Execute only an invocation explicitly requested by the caller. */
export async function executeBuildKitInvocation(invocation, {
  spawnImpl = spawn,
  inspectArchiveImpl = inspectOciArchiveFile,
  inspectRootfsImpl = inspectOciRootfsFile,
  materializeLayoutImpl = materializeOciLayoutArchive,
  signal,
  terminationGraceMs = 5000,
  killProcessGroupImpl = (pid, processSignal) => process.kill(-pid, processSignal),
} = {}) {
  if (!invocation || !['buildctl', 'docker'].includes(invocation.command) || !Array.isArray(invocation.args)) throw new Error('Invalid BuildKit invocation');
  if (!invocation.builderEvidence || invocation.builderEvidence.schema_version !== 1 ||
      !['buildctl', 'buildx'].includes(invocation.builderEvidence.driver) ||
      !/^[a-f0-9]{64}$/.test(invocation.builderEvidence.worker_configuration_sha256 || '')) {
    throw new Error('Verified BuildKit builder evidence is required before execution');
  }
  if (signal?.aborted) throw Object.assign(new Error('BuildKit command was cancelled'), { name: 'AbortError' });
  if (signal !== undefined && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) throw new Error('BuildKit cancellation signal must be an AbortSignal');
  if (!Number.isInteger(terminationGraceMs) || terminationGraceMs < 0 || terminationGraceMs > 60000) throw new Error('Invalid BuildKit termination grace period');
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl(invocation.command, invocation.args, {
      cwd: invocation.contextDirectory, stdio: 'inherit', shell: false, windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let aborted = false;
    let timer;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const finish = (callback, value) => { cleanup(); callback(value); };
    const terminate = (processSignal) => {
      if (process.platform !== 'win32' && Number.isInteger(child.pid)) killProcessGroupImpl(child.pid, processSignal);
      else if (typeof child.kill === 'function') child.kill(processSignal);
      else throw new Error('Cannot signal the BuildKit client process');
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      try { terminate('SIGTERM'); }
      catch (error) {
        if (error.code !== 'ESRCH') { finish(rejectPromise, error); return; }
      }
      timer = setTimeout(() => {
        try { terminate('SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') finish(rejectPromise, error); }
      }, terminationGraceMs);
      timer.unref?.();
    };
    child.once('error', (error) => finish(rejectPromise, error));
    child.once('close', (code, processSignal) => {
      if (aborted) finish(rejectPromise, Object.assign(new Error('BuildKit command was cancelled'), { name: 'AbortError' }));
      else if (code === 0) finish(resolvePromise);
      else finish(rejectPromise, new Error('BuildKit command failed' + (processSignal ? ' with signal ' + processSignal : ' with exit code ' + code)));
    });
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
  let info;
  try { info = await lstat(invocation.outputFile); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('BuildKit reported success but did not produce an OCI archive'); throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error('BuildKit reported success but did not produce a non-empty OCI archive');
  const provides = invocation.artifactInterfaces?.provides || [];
  const requiredHeaders = [...new Set(provides.flatMap((item) => item.headers || []))].sort();
  const requiredSonames = [...new Set(provides.flatMap((item) => (item.libraries || []).map((library) => library.soname).filter(Boolean)))].sort();
  let inspection, rootfs, producerToolchain = null;
  if (requiredHeaders.length || requiredSonames.length || invocation.expectedProducer) {
    rootfs = await inspectRootfsImpl(invocation.outputFile, { requiredHeaders, requiredSonames }, {
      captureFiles: invocation.expectedProducer ? { '/opt/forge/metadata.json': 65536 } : {},
    });
    const invalid = (rootfs.images || []).filter((image) => !image.requirements?.valid);
    if (!rootfs.images?.length || invalid.length) {
      throw new Error('Built OCI artifact does not satisfy its declared filesystem interfaces: ' + JSON.stringify(invalid.map((image) => image.requirements)));
    }
    if (invocation.expectedProducer) {
      if (rootfs.images.length !== 1) throw new Error('Provider OCI artifact must contain exactly one image for producer metadata verification');
      const raw = rootfs.images[0].captured_files?.['/opt/forge/metadata.json'];
      if (!raw) throw new Error('Provider OCI artifact is missing bounded /opt/forge/metadata.json');
      let metadata;
      try { metadata = JSON.parse(raw); } catch { throw new Error('Provider /opt/forge/metadata.json is not valid JSON'); }
      const evidence = metadata.forgeBuild;
      if (!evidence || evidence.schemaVersion !== 1 || evidence.toolchain !== invocation.expectedProducer.toolchain ||
          evidence.cpuProfile !== invocation.expectedProducer.cpu_profile || typeof evidence.compilerVersion !== 'string' ||
          !evidence.compilerVersion || typeof evidence.targetTriple !== 'string' || !evidence.targetTriple ||
          !Array.isArray(evidence.cpuCompilerArgs) ||
          JSON.stringify(evidence.cpuCompilerArgs) !== JSON.stringify(invocation.expectedProducer.compiler_args)) {
        throw new Error('Provider producer compiler/profile metadata does not match the Forge build plan: ' + JSON.stringify(evidence || null));
      }
      producerToolchain = { toolchain: evidence.toolchain, compiler_version: evidence.compilerVersion,
        target_triple: evidence.targetTriple, cpu_profile: evidence.cpuProfile, cpu_compiler_args: evidence.cpuCompilerArgs };
    }
    inspection = { image_count: rootfs.image_count, verified_layer_count: rootfs.verified_layer_count };
  } else {
    inspection = await inspectArchiveImpl(invocation.outputFile);
  }
  const layout = invocation.layoutDirectory ? await materializeLayoutImpl(invocation.outputFile, invocation.layoutDirectory) : null;
  return { output_file: invocation.outputFile, size: info.size, build_identity: invocation.buildIdentity, planned_build_identity: invocation.plannedBuildIdentity || invocation.buildIdentity, builder_evidence: invocation.builderEvidence, artifact_kind: invocation.artifactKind, oci: inspection, ...(rootfs ? { rootfs } : {}), ...(producerToolchain ? { producer_toolchain: producerToolchain } : {}), ...(layout ? { layout } : {}) };
}
