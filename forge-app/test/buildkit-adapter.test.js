import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuildKitInvocation, executeBuildKitInvocation, resolveArtifactBuildIdentity } from '../src/buildkit-adapter.js';

const builderEvidence = { schema_version: 1, driver: 'buildx', client_version: 'Docker 29.0.0', plugin_version: 'buildx 0.30.0', builder_driver: 'docker-container', buildkit_versions: ['v0.20.2'], worker_count: 1, worker_platforms: ['linux/amd64'], worker_configuration_sha256: 'd'.repeat(64) };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-buildkit-'));
  const context = join(root, 'context');
  await mkdir(context);
  const containerfile = 'FROM scratch\\n';
  await writeFile(join(context, 'Containerfile'), containerfile);
  const files = [{ path: 'Containerfile', size: Buffer.byteLength(containerfile), mode: '644', sha256: createHash('sha256').update(containerfile).digest('hex') }];
  const contextDigest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const containerfileSha = files[0].sha256;
  const metadata = { schema_version: 1, product: 'solo', upstream_version: '1.0', recipe_revision: 1, containerfile: 'Containerfile', containerfile_sha256: containerfileSha, declared_build_args: ['CPU_TARGET'], context_digest: contextDigest, files };
  await writeFile(join(context, 'forge-build-context.json'), JSON.stringify(metadata));
  const buildArguments = { schema_version: 1, product: 'solo', upstream_version: '1.0', recipe_revision: 1, cpu_profile: 'generic', toolchain: 'gcc', compiler_target: 'x86-64', compiler_args: ['-march=x86-64'], build_args: { CPU_TARGET: 'generic' }, containerfile: 'Containerfile', containerfile_sha256: containerfileSha, context_digest: contextDigest };
  await writeFile(join(context, 'forge-build-args.json'), JSON.stringify(buildArguments));
  const node = { product: 'solo', upstream_version: '1.0', recipe_revision: 1, artifact_kind: 'provider', platform: 'linux/amd64', build_identity: 'a'.repeat(64), build_context: { context_digest: contextDigest, containerfile_sha256: containerfileSha }, build_arguments: buildArguments, artifact_interfaces: null, dependencies: [] };
  const plan = { status: 'ready', build_order: [node] };
  return { root, context, node, plan, output: join(root, 'out.oci.tar') };
}

test('prepares shell-free buildctl OCI export with verified snapshot and arguments', async () => {
  const data = await fixture();
  try {
    const result = await createBuildKitInvocation({ plan: data.plan, node: data.node, contextDirectory: data.context, outputFile: data.output, driver: 'buildctl' });
    assert.equal(result.command, 'buildctl');
    assert.ok(result.args.includes('--frontend'));
    assert.ok(result.args.includes('build-arg:CPU_TARGET=generic'));
    assert.ok(result.args.includes(`type=oci,dest=${data.output}`));
    assert.ok(result.args.includes(`context=${data.context}`));
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('prepares Docker Buildx OCI export and optional builder selection', async () => {
  const data = await fixture();
  try {
    const result = await createBuildKitInvocation({ plan: data.plan, node: data.node, contextDirectory: data.context, outputFile: data.output, driver: 'buildx', builder: 'atlas-builder' });
    assert.equal(result.command, 'docker');
    assert.equal(result.args[0], 'buildx');
    assert.ok(result.args.includes('--builder'));
    assert.ok(result.args.includes('atlas-builder'));
    assert.ok(result.args.includes('--build-arg'));
    assert.ok(result.args.includes('--provenance=false'));
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('pins SOURCE_DATE_EPOCH and rewrites OCI layer timestamps for both BuildKit drivers', async () => {
  const data = await fixture();
  try {
    const node = { ...data.node, source_date_epoch: 1700000000 };
    const plan = { ...data.plan, build_order: [node] };
    const buildx = await createBuildKitInvocation({ plan, node, contextDirectory: data.context, outputFile: data.output, driver: 'buildx' });
    const output = buildx.args[buildx.args.indexOf('--output') + 1];
    assert.equal(output, 'type=oci,dest=' + data.output + ',rewrite-timestamp=true');
    assert.ok(buildx.args.includes('SOURCE_DATE_EPOCH=1700000000'));
    const buildctl = await createBuildKitInvocation({ plan, node, contextDirectory: data.context, outputFile: data.output, driver: 'buildctl' });
    assert.ok(buildctl.args.includes('build-arg:SOURCE_DATE_EPOCH=1700000000'));
    assert.ok(buildctl.args.includes('type=oci,dest=' + data.output + ',rewrite-timestamp=true'));
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects invalid source date epochs before invoking BuildKit', async () => {
  const data = await fixture();
  try {
    const node = { ...data.node, source_date_epoch: -1 };
    const plan = { ...data.plan, build_order: [node] };
    await assert.rejects(createBuildKitInvocation({ plan, node, contextDirectory: data.context, outputFile: data.output }), /source_date_epoch/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects provisional plans, mismatched build nodes and unsupported artifact kinds', async () => {
  const data = await fixture();
  try {
    await assert.rejects(createBuildKitInvocation({ plan: { ...data.plan, status: 'provisional' }, node: data.node, contextDirectory: data.context, outputFile: data.output }), /ready build plan/);
    const changedNode = { ...data.node, product: 'different' };
    await assert.rejects(createBuildKitInvocation({ plan: { ...data.plan, build_order: [changedNode] }, node: data.node, contextDirectory: data.context, outputFile: data.output }), /does not exactly match/);
    const unsupportedNode = { ...data.node, artifact_kind: 'host-bundle' };
    await assert.rejects(createBuildKitInvocation({ plan: { ...data.plan, build_order: [unsupportedNode] }, node: unsupportedNode, contextDirectory: data.context, outputFile: data.output }), /does not support artifact kind/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects changed snapshot files, mismatched build arguments and output overwrite', async () => {
  const data = await fixture();
  try {
    await writeFile(join(data.context, 'Containerfile'), 'FROM busybox\\n');
    await assert.rejects(createBuildKitInvocation({ plan: data.plan, node: data.node, contextDirectory: data.context, outputFile: data.output }), /integrity check failed/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
  const second = await fixture();
  try {
    await writeFile(join(second.context, 'forge-build-args.json'), JSON.stringify({ build_args: { CPU_TARGET: 'x86-64-v3' } }));
    await assert.rejects(createBuildKitInvocation({ plan: second.plan, node: second.node, contextDirectory: second.context, outputFile: second.output }), /do not match/);
    const validArgs = { ...second.node.build_arguments };
    await writeFile(join(second.context, 'forge-build-args.json'), JSON.stringify(validArgs));
    await writeFile(second.output, 'exists');
    await assert.rejects(createBuildKitInvocation({ plan: second.plan, node: second.node, contextDirectory: second.context, outputFile: second.output }), /Refusing to overwrite/);
  } finally { await rm(second.root, { recursive: true, force: true }); }
});

test('rejects non-empty invalid OCI output even when BuildKit exits successfully', async () => {
  const data = await fixture();
  try {
    const invocation = { command: 'buildctl', args: ['build'], contextDirectory: data.context, outputFile: data.output, buildIdentity: data.node.build_identity, artifactKind: data.node.artifact_kind, builderEvidence };
    await assert.rejects(executeBuildKitInvocation(invocation, { spawnImpl: () => {
      const child = new EventEmitter();
      queueMicrotask(async () => { await writeFile(data.output, 'not an OCI archive'); child.emit('close', 0, null); });
      return child;
    } }), /Invalid OCI archive/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});


test('passes declared headers and SONAMEs to post-build rootfs verification and rejects missing files', async () => {
  const data = await fixture();
  try {
    const interfaces = { provides: [{ headers: ['zlib.h'], libraries: [{ name: 'z', soname: 'libz.so.1' }] }] };
    const invocation = {
      command: 'buildctl', args: ['build'], contextDirectory: data.context,
      outputFile: data.output, buildIdentity: data.node.build_identity,
      artifactKind: data.node.artifact_kind, artifactInterfaces: interfaces, builderEvidence,
    };
    let observed;
    const spawnImpl = () => {
      const child = new EventEmitter();
      queueMicrotask(async () => { await writeFile(data.output, 'synthetic OCI archive'); child.emit('close', 0, null); });
      return child;
    };
    await assert.rejects(executeBuildKitInvocation(invocation, {
      spawnImpl,
      inspectRootfsImpl: async (_file, requirements) => {
        observed = requirements;
        return { image_count: 1, verified_layer_count: 1, images: [{ requirements: { valid: false, headers: [{ header: 'zlib.h', present: false }], sonames: [{ soname: 'libz.so.1', present: false }] } }] };
      },
    }), /does not satisfy its declared filesystem interfaces/);
    assert.deepEqual(observed, { requiredHeaders: ['zlib.h'], requiredSonames: ['libz.so.1'] });
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('returns rootfs evidence when declared provider files are present', async () => {
  const data = await fixture();
  try {
    const invocation = {
      command: 'buildctl', args: ['build'], contextDirectory: data.context,
      outputFile: data.output, buildIdentity: data.node.build_identity,
      artifactKind: data.node.artifact_kind, builderEvidence,
      artifactInterfaces: { provides: [{ headers: ['jemalloc/jemalloc.h'], libraries: [{ name: 'jemalloc', soname: 'libjemalloc.so.2' }] }] },
    };
    const spawnImpl = () => {
      const child = new EventEmitter();
      queueMicrotask(async () => { await writeFile(data.output, 'synthetic OCI archive'); child.emit('close', 0, null); });
      return child;
    };
    const result = await executeBuildKitInvocation(invocation, {
      spawnImpl,
      inspectRootfsImpl: async (_file, requirements) => ({
        image_count: 1, verified_layer_count: 2,
        images: [{ requirements: { valid: true, headers: requirements.requiredHeaders.map((header) => ({ header, present: true })), sonames: requirements.requiredSonames.map((soname) => ({ soname, present: true })) } }],
      }),
    });
    assert.equal(result.rootfs.images[0].requirements.valid, true);
    assert.equal(result.oci.image_count, 1);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});


async function setNamedContext(data, alias) {
  const containerfile = 'FROM ' + alias + String.fromCharCode(10);
  await writeFile(join(data.context, 'Containerfile'), containerfile);
  const metadataPath = join(data.context, 'forge-build-context.json');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  metadata.files[0] = {
    path: 'Containerfile',
    size: Buffer.byteLength(containerfile),
    mode: '644',
    sha256: createHash('sha256').update(containerfile).digest('hex'),
  };
  metadata.containerfile_sha256 = metadata.files[0].sha256;
  metadata.context_digest = createHash('sha256').update(JSON.stringify(metadata.files)).digest('hex');
  await writeFile(metadataPath, JSON.stringify(metadata));
  const args = { ...data.node.build_arguments, containerfile_sha256: metadata.containerfile_sha256, context_digest: metadata.context_digest };
  await writeFile(join(data.context, 'forge-build-args.json'), JSON.stringify(args));
  data.node.build_context = { context_digest: metadata.context_digest, containerfile_sha256: metadata.containerfile_sha256 };
  data.node.build_arguments = args;
}
async function dependencyLayout(root) {
  const layoutDirectory = join(root, 'dependency-layout');
  await mkdir(join(layoutDirectory, 'blobs', 'sha256'), { recursive: true });
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2 }));
  const manifestDigest = createHash('sha256').update(manifest).digest('hex');
  const index = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    manifests: [{
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: 'sha256:' + manifestDigest,
      size: manifest.length,
    }],
  }));
  const layout = Buffer.from(JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await writeFile(join(layoutDirectory, 'oci-layout'), layout);
  await writeFile(join(layoutDirectory, 'index.json'), index);
  await writeFile(join(layoutDirectory, 'blobs', 'sha256', manifestDigest), manifest);
  const inventory = [
    { path: 'blobs/sha256/' + manifestDigest, size: manifest.length, sha256: manifestDigest },
    { path: 'index.json', size: index.length, sha256: createHash('sha256').update(index).digest('hex') },
    { path: 'oci-layout', size: layout.length, sha256: createHash('sha256').update(layout).digest('hex') },
  ].sort((a, b) => a.path.localeCompare(b.path));
  return {
    layout_directory: layoutDirectory,
    manifest_digest: 'sha256:' + manifestDigest,
    layout_digest: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
    product: 'dep',
    upstream_version: '1.0',
    planned_build_identity: 'b'.repeat(64),
    build_identity: 'c'.repeat(64),
    artifact_kind: 'provider',
  };
}

test('passes digest-pinned OCI named contexts to Buildx for exact dependency artifacts', async () => {
  const data = await fixture();
  try {
    await setNamedContext(data, 'depctx');
    const artifact = await dependencyLayout(data.root);
    const dependency = { product: 'dep', version: '1.0', build_identity: artifact.planned_build_identity, build_context: 'depctx' };
    const node = { ...data.node, dependencies: [dependency] };
    const plannedDependency = { product: 'dep', upstream_version: '1.0', build_identity: artifact.planned_build_identity, artifact_kind: 'provider' };
    const plan = { status: 'ready', build_order: [plannedDependency, node] };
    const result = await createBuildKitInvocation({
      plan, node, contextDirectory: data.context, outputFile: data.output,
      driver: 'buildx', dependencyArtifacts: { depctx: artifact },
    });
    const contextArg = result.args[result.args.indexOf('--build-context') + 1];
    assert.equal(contextArg, 'depctx=oci-layout://' + artifact.layout_directory + '@' + artifact.manifest_digest);
    assert.notEqual(result.buildIdentity, node.build_identity);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('passes digest-pinned OCI named contexts to buildctl', async () => {
  const data = await fixture();
  try {
    await setNamedContext(data, 'depctx');
    const artifact = await dependencyLayout(data.root);
    const dependency = { product: 'dep', version: '1.0', build_identity: artifact.planned_build_identity, build_context: 'depctx' };
    const node = { ...data.node, dependencies: [dependency] };
    const plannedDependency = { product: 'dep', upstream_version: '1.0', build_identity: artifact.planned_build_identity, artifact_kind: 'provider' };
    const plan = { status: 'ready', build_order: [plannedDependency, node] };
    const result = await createBuildKitInvocation({
      plan, node, contextDirectory: data.context, outputFile: data.output,
      driver: 'buildctl', dependencyArtifacts: { depctx: artifact },
    });
    assert.ok(result.args.includes('depctx=' + artifact.layout_directory));
    assert.ok(result.args.includes('context:depctx=oci-layout://depctx@' + artifact.manifest_digest));
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects missing built dependency artifacts and changes resolved identity when provider digest changes', async () => {
  const data = await fixture();
  try {
    await setNamedContext(data, 'depctx');
    const dependency = { product: 'dep', version: '1.0', build_identity: 'b'.repeat(64), build_context: 'depctx' };
    const node = { ...data.node, dependencies: [dependency] };
    const plannedDependency = { product: 'dep', upstream_version: '1.0', build_identity: dependency.build_identity, artifact_kind: 'provider' };
    const plan = { status: 'ready', build_order: [plannedDependency, node] };
    await assert.rejects(createBuildKitInvocation({
      plan, node, contextDirectory: data.context, outputFile: data.output,
    }), /Missing or mismatched/);
    const first = {
      depctx: {
        product: 'dep', upstream_version: '1.0', planned_build_identity: 'b'.repeat(64),
        build_identity: 'c'.repeat(64), manifest_digest: 'sha256:' + '1'.repeat(64),
        layout_digest: '2'.repeat(64), layout_directory: '/tmp/first', artifact_kind: 'provider',
      },
    };
    const second = {
      depctx: { ...first.depctx, manifest_digest: 'sha256:' + '3'.repeat(64), layout_digest: '4'.repeat(64) },
    };
    assert.notEqual(resolveArtifactBuildIdentity(node, first), resolveArtifactBuildIdentity(node, second));
  } finally { await rm(data.root, { recursive: true, force: true }); }
});


test('captures and verifies actual producer compiler metadata against the Forge plan', async () => {
  const data = await fixture();
  try {
    const expectedProducer = {
      toolchain: 'gcc', cpu_profile: 'generic',
      compiler_args: ['-march=x86-64', '-mtune=generic'],
    };
    const invocation = {
      command: 'buildctl', args: ['build'], contextDirectory: data.context,
      outputFile: data.output, buildIdentity: data.node.build_identity,
      plannedBuildIdentity: data.node.build_identity, artifactKind: 'provider', builderEvidence,
      artifactInterfaces: { provides: [{ headers: [], libraries: [] }] },
      expectedProducer,
    };
    const metadata = JSON.stringify({ forgeBuild: {
      schemaVersion: 1, toolchain: 'gcc', compilerVersion: '14.2.0',
      targetTriple: 'x86_64-linux-gnu', cpuProfile: 'generic',
      cpuCompilerArgs: ['-march=x86-64', '-mtune=generic'],
    } });
    let captureOptions;
    const spawnImpl = () => {
      const child = new EventEmitter();
      queueMicrotask(async () => { await writeFile(data.output, 'synthetic OCI archive'); child.emit('close', 0, null); });
      return child;
    };
    const result = await executeBuildKitInvocation(invocation, {
      spawnImpl,
      inspectRootfsImpl: async (_file, _requirements, options) => {
        captureOptions = options;
        return { image_count: 1, verified_layer_count: 1, images: [{
          requirements: { valid: true }, captured_files: { '/opt/forge/metadata.json': metadata },
        }] };
      },
    });
    assert.deepEqual(captureOptions, { captureFiles: { '/opt/forge/metadata.json': 65536 } });
    assert.deepEqual(result.producer_toolchain, {
      toolchain: 'gcc', compiler_version: '14.2.0',
      target_triple: 'x86_64-linux-gnu', cpu_profile: 'generic',
      cpu_compiler_args: ['-march=x86-64', '-mtune=generic'],
    });
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects producer metadata that differs from planned toolchain, profile or compiler flags', async () => {
  const cases = [
    { toolchain: 'clang', cpuProfile: 'generic', cpuCompilerArgs: ['-march=x86-64', '-mtune=generic'] },
    { toolchain: 'gcc', cpuProfile: 'x86-64-v3', cpuCompilerArgs: ['-march=x86-64', '-mtune=generic'] },
    { toolchain: 'gcc', cpuProfile: 'generic', cpuCompilerArgs: ['-march=x86-64'] },
  ];
  for (const change of cases) {
    const data = await fixture();
    try {
      const invocation = {
        command: 'buildctl', args: ['build'], contextDirectory: data.context,
        outputFile: data.output, buildIdentity: data.node.build_identity,
        artifactKind: 'provider', artifactInterfaces: { provides: [] }, builderEvidence,
        expectedProducer: { toolchain: 'gcc', cpu_profile: 'generic', compiler_args: ['-march=x86-64', '-mtune=generic'] },
      };
      const metadata = JSON.stringify({ forgeBuild: {
        schemaVersion: 1, ...change, compilerVersion: '14.2.0',
        targetTriple: 'x86_64-linux-gnu',
      } });
      const spawnImpl = () => {
        const child = new EventEmitter();
        queueMicrotask(async () => { await writeFile(data.output, 'synthetic OCI archive'); child.emit('close', 0, null); });
        return child;
      };
      await assert.rejects(executeBuildKitInvocation(invocation, {
        spawnImpl,
        inspectRootfsImpl: async () => ({ image_count: 1, verified_layer_count: 1, images: [{
          requirements: { valid: true }, captured_files: { '/opt/forge/metadata.json': metadata },
        }] }),
      }), /does not match the Forge build plan/);
    } finally { await rm(data.root, { recursive: true, force: true }); }
  }
});


test('includes BuildKit toolchain and worker configuration in the resolved artifact identity', async () => {
  const data = await fixture();
  try {
    const first = resolveArtifactBuildIdentity(data.node, {}, builderEvidence);
    const second = resolveArtifactBuildIdentity(data.node, {}, {
      ...builderEvidence, worker_configuration_sha256: 'e'.repeat(64),
    });
    assert.notEqual(first, data.node.build_identity);
    assert.notEqual(first, second);
    const invocation = await createBuildKitInvocation({
      plan: data.plan, node: data.node, contextDirectory: data.context,
      outputFile: data.output, driver: 'buildx', builderEvidence,
    });
    assert.equal(invocation.buildIdentity, first);
    assert.deepEqual(invocation.builderEvidence, builderEvidence);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('refuses to execute a BuildKit invocation without verified builder evidence', async () => {
  const data = await fixture();
  try {
    const invocation = {
      command: 'buildctl', args: ['build'], contextDirectory: data.context,
      outputFile: data.output, buildIdentity: data.node.build_identity,
      artifactKind: data.node.artifact_kind,
    };
    await assert.rejects(
      executeBuildKitInvocation(invocation),
      /builder evidence is required before execution/
    );
  } finally { await rm(data.root, { recursive: true, force: true }); }
});


test('cancels only the isolated BuildKit client process group and reports cancellation', async () => {
  const data = await fixture();
  try {
    const invocation = { command: 'buildctl', args: ['build'], contextDirectory: data.context, outputFile: data.output, buildIdentity: data.node.build_identity, artifactKind: data.node.artifact_kind, builderEvidence };
    const controller = new AbortController();
    const signals = [];
    let child;
    const pending = executeBuildKitInvocation(invocation, {
      signal: controller.signal,
      spawnImpl: () => {
        child = new EventEmitter();
        child.pid = 43210;
        return child;
      },
      killProcessGroupImpl: (pid, processSignal) => {
        assert.equal(pid, 43210);
        signals.push(processSignal);
        queueMicrotask(() => child.emit('close', null, processSignal));
      },
    });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError', message: 'BuildKit command was cancelled' });
    assert.deepEqual(signals, ['SIGTERM']);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('does not spawn a BuildKit client when cancellation was already requested', async () => {
  const data = await fixture();
  try {
    const invocation = { command: 'buildctl', args: ['build'], contextDirectory: data.context, outputFile: data.output, buildIdentity: data.node.build_identity, artifactKind: data.node.artifact_kind, builderEvidence };
    const controller = new AbortController();
    controller.abort();
    let spawned = false;
    await assert.rejects(executeBuildKitInvocation(invocation, {
      signal: controller.signal,
      spawnImpl: () => { spawned = true; throw new Error('must not spawn'); },
    }), { name: 'AbortError' });
    assert.equal(spawned, false);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});
