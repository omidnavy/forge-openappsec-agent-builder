import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectOciArchiveFile, materializeOciLayoutArchive, verifyOciLayoutDirectory } from '../src/oci-archive.js';
import { inspectOciLayerDiffIdsFile, inspectOciRootfsFile } from '../src/oci-layer-verifier.js';

const builder = 'forge-oci-validation';
const root = await mkdtemp(join(tmpdir(), 'forge-buildkit-oci-'));
const context = join(root, 'context');
const output = join(root, 'image.oci.tar');
let builderCreateAttempted = false;

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: false, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' failed with exit code ' + result.status);
}

try {
  await mkdir(context);
  await writeFile(join(context, 'Containerfile'), 'FROM scratch\nCOPY payload.txt /atlas-proof.txt\n');
  await writeFile(join(context, 'payload.txt'), 'System Atlas Forge BuildKit OCI integration proof\n');

  run('docker', ['buildx', 'version']);
  builderCreateAttempted = true;
  run('docker', ['buildx', 'create', '--name', builder, '--driver', 'docker-container', '--use', '--bootstrap']);
  run('docker', [
    'buildx', 'build',
    '--builder', builder,
    '--platform', 'linux/amd64',
    '--file', join(context, 'Containerfile'),
    '--provenance=false',
    '--output', 'type=oci,dest=' + output,
    '--progress=plain',
    context
  ]);

  const result = await inspectOciArchiveFile(output);
  const layers = await inspectOciLayerDiffIdsFile(output);
  const rootfs = await inspectOciRootfsFile(output, { requiredPaths: ['atlas-proof.txt'] });
  assert.equal(rootfs.images[0].requirements.valid, true);
  assert.ok(layers.verified_layer_count >= 1);
  assert.equal(layers.images[0].os, 'linux');
  assert.equal(layers.images[0].architecture, 'amd64');
  assert.ok(layers.images[0].layers.every((layer) => layer.diff_id.startsWith('sha256:')));
  assert.equal(result.format, 'oci-image-layout');
  assert.equal(result.layout_version, '1.0.0');
  assert.ok(result.manifest_count >= 1);
  assert.ok(result.file_count >= 5);
  assert.ok(result.archive_size > 0);
  assert.match(result.archive_sha256, /^[a-f0-9]{64}$/);
  process.stdout.write('Real BuildKit OCI export verified: ' + JSON.stringify(result) + '\n');
  const providerLayoutDirectory = join(root, 'provider-layout');
  const providerLayout = await materializeOciLayoutArchive(output, providerLayoutDirectory);
  const verifiedLayout = await verifyOciLayoutDirectory(providerLayoutDirectory, {
    manifestDigest: providerLayout.manifest_digest,
    layoutDigest: providerLayout.layout_digest,
  });
  assert.equal(verifiedLayout.manifest_digest, providerLayout.manifest_digest);

  const consumerContext = join(root, 'consumer-context');
  const consumerOutput = join(root, 'consumer.oci.tar');
  await mkdir(consumerContext);
  await writeFile(join(consumerContext, 'Containerfile'), 'FROM scratch\nCOPY --from=provider /atlas-proof.txt /provider-proof.txt\n');
  run('docker', [
    'buildx', 'build',
    '--builder', builder,
    '--platform', 'linux/amd64',
    '--file', join(consumerContext, 'Containerfile'),
    '--provenance=false',
    '--build-context', 'provider=oci-layout://' + encodeURI(providerLayoutDirectory) + '@' + providerLayout.manifest_digest,
    '--output', 'type=oci,dest=' + consumerOutput,
    '--progress=plain',
    consumerContext
  ]);
  const consumerRootfs = await inspectOciRootfsFile(consumerOutput, { requiredPaths: ['provider-proof.txt'] });
  assert.equal(consumerRootfs.images[0].requirements.valid, true);
  process.stdout.write('Real BuildKit digest-pinned OCI named-context handoff verified: ' + JSON.stringify({
    provider_manifest_digest: providerLayout.manifest_digest,
    provider_layout_digest: providerLayout.layout_digest,
    consumer_rootfs: consumerRootfs.images[0].requirements,
  }) + '\n');
} finally {
  if (builderCreateAttempted) {
    const cleanup = spawnSync('docker', ['buildx', 'rm', '--force', builder], { stdio: 'inherit', shell: false, windowsHide: true });
    if (cleanup.error) process.stderr.write('Buildx cleanup failed: ' + cleanup.error.message + '\n');
  }
  await rm(root, { recursive: true, force: true });
}
