import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuildKitInvocation, executeBuildKitInvocation } from '../src/buildkit-adapter.js';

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
  const node = { product: 'solo', upstream_version: '1.0', recipe_revision: 1, artifact_kind: 'provider', platform: 'linux/amd64', build_identity: 'a'.repeat(64), build_context: { context_digest: contextDigest, containerfile_sha256: containerfileSha }, build_arguments: buildArguments, artifact_interfaces: null };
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
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects provisional plans, dependency graphs and unsupported artifact kinds', async () => {
  const data = await fixture();
  try {
    await assert.rejects(createBuildKitInvocation({ plan: { ...data.plan, status: 'provisional' }, node: data.node, contextDirectory: data.context, outputFile: data.output }), /ready build plan/);
    await assert.rejects(createBuildKitInvocation({ plan: { ...data.plan, build_order: [data.node, data.node] }, node: data.node, contextDirectory: data.context, outputFile: data.output }), /standalone products/);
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
    const invocation = { command: 'buildctl', args: ['build'], contextDirectory: data.context, outputFile: data.output, buildIdentity: data.node.build_identity, artifactKind: data.node.artifact_kind };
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
      artifactKind: data.node.artifact_kind, artifactInterfaces: interfaces,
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
      artifactKind: data.node.artifact_kind,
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
