import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectOciLayerDiffIdsFile, inspectOciRootfsFile } from '../src/oci-layer-verifier.js';
import { materializeOciLayoutArchive, verifyOciLayoutDirectory } from '../src/oci-archive.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const descriptor = (bytes, mediaType) => ({ mediaType, digest: 'sha256:' + sha(bytes), size: bytes.length });
function tar(files) {
  const blocks = [];
  for (const [name, data] of files) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header, data);
    const padding = (512 - data.length % 512) % 512;
    if (padding) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
function makeArchive({ gzip = false, corruptDiffId = false } = {}) {
  const layerTar = tar([['atlas-proof.txt', Buffer.from('verified layer contents\\n')]]);
  const layer = gzip ? gzipSync(layerTar) : layerTar;
  const layerMedia = gzip ? 'application/vnd.oci.image.layer.v1.tar+gzip' : 'application/vnd.oci.image.layer.v1.tar';
  const diff = 'sha256:' + sha(corruptDiffId ? Buffer.from('wrong') : layerTar);
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [diff] } }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: descriptor(config, 'application/vnd.oci.image.config.v1+json'), layers: [descriptor(layer, layerMedia)] }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ ...descriptor(manifest, 'application/vnd.oci.image.manifest.v1+json'), platform: { os: 'linux', architecture: 'amd64' } }] }));
  return tar([
    ['oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}')],
    ['index.json', index],
    ['blobs/sha256/' + sha(manifest), manifest],
    ['blobs/sha256/' + sha(config), config],
    ['blobs/sha256/' + sha(layer), layer]
  ]);
}
async function withArchive(options, callback) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-layer-'));
  const file = join(directory, 'image.oci.tar');
  try { await writeFile(file, makeArchive(options)); await callback(file); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('recomputes DiffIDs from an uncompressed layer TAR', async () => {
  await withArchive({}, async (file) => {
    const result = await inspectOciLayerDiffIdsFile(file);
    assert.equal(result.image_count, 1);
    assert.equal(result.verified_layer_count, 1);
    assert.equal(result.images[0].layers[0].compression, 'none');
    assert.ok(result.images[0].layers[0].uncompressed_size > 0);
  });
});

test('decompresses gzip layers before verifying their DiffIDs', async () => {
  await withArchive({ gzip: true }, async (file) => {
    const result = await inspectOciLayerDiffIdsFile(file);
    assert.equal(result.images[0].layers[0].compression, 'gzip');
    assert.ok(result.images[0].layers[0].compressed_size < result.images[0].layers[0].uncompressed_size);
  });
});

test('rejects a layer whose decompressed bytes do not match the config DiffID', async () => {
  await withArchive({ gzip: true, corruptDiffId: true }, async (file) => {
    await assert.rejects(() => inspectOciLayerDiffIdsFile(file), /uncompressed layer DiffID mismatch/);
  });
});

test('inspects merged rootfs entries and evaluates required paths, headers and SONAMEs', async () => {
  await withArchive({}, async (file) => {
    const result = await inspectOciRootfsFile(file, {
      requiredPaths: ['atlas-proof.txt'],
      requiredHeaders: ['atlas-proof.txt'],
      requiredSonames: ['atlas-proof.txt']
    });
    assert.equal(result.images[0].rootfs_entry_count, 1);
    assert.equal(result.images[0].requirements.valid, true);
    assert.equal(result.images[0].requirements.paths[0].present, true);
    assert.equal(result.images[0].requirements.headers[0].present, true);
    assert.equal(result.images[0].requirements.sonames[0].present, true);
  });
});

test('reports missing provider interface requirements without claiming success', async () => {
  await withArchive({}, async (file) => {
    const result = await inspectOciRootfsFile(file, {
      requiredPaths: ['usr/lib/libz.so.1'],
      requiredHeaders: ['zlib.h'],
      requiredSonames: ['libz.so.1']
    });
    assert.equal(result.images[0].requirements.valid, false);
    assert.equal(result.images[0].requirements.paths[0].present, false);
    assert.equal(result.images[0].requirements.headers[0].present, false);
    assert.equal(result.images[0].requirements.sonames[0].present, false);
  });
});


test('materializes a verified OCI archive as a digest-addressable layout for dependency handoff', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-layout-'));
  const archive = join(directory, 'provider.oci.tar');
  const layoutDirectory = join(directory, 'provider-layout');
  try {
    await writeFile(archive, makeArchive());
    const materialized = await materializeOciLayoutArchive(archive, layoutDirectory);
    assert.match(materialized.manifest_digest, /^sha256:[a-f0-9]{64}$/);
    assert.match(materialized.layout_digest, /^[a-f0-9]{64}$/);
    const verified = await verifyOciLayoutDirectory(layoutDirectory, {
      manifestDigest: materialized.manifest_digest,
      layoutDigest: materialized.layout_digest,
    });
    assert.equal(verified.manifest_digest, materialized.manifest_digest);
    assert.equal(verified.layout_digest, materialized.layout_digest);
    const blobPath = join(layoutDirectory, 'blobs', 'sha256', materialized.manifest_digest.slice(7));
    await writeFile(blobPath, 'tampered manifest');
    await assert.rejects(verifyOciLayoutDirectory(layoutDirectory, {
      manifestDigest: materialized.manifest_digest,
      layoutDigest: materialized.layout_digest,
    }), /layout digest mismatch/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test('does not remove an existing directory when OCI layout materialization is refused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-layout-existing-'));
  const archive = join(directory, 'provider.oci.tar');
  const layoutDirectory = join(directory, 'existing-layout');
  try {
    await writeFile(archive, makeArchive());
    await import('node:fs/promises').then(({ mkdir }) => mkdir(layoutDirectory));
    await writeFile(join(layoutDirectory, 'keep.txt'), 'preserve');
    await assert.rejects(materializeOciLayoutArchive(archive, layoutDirectory));
    assert.equal(await (await import('node:fs/promises')).readFile(join(layoutDirectory, 'keep.txt'), 'utf8'), 'preserve');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('captures an allowlisted file from a verified OCI rootfs', async () => {
  await withArchive({}, async (file) => {
    const result = await inspectOciRootfsFile(file, {}, { captureFiles: { '/atlas-proof.txt': 128 } });
    assert.equal(result.images[0].captured_files['/atlas-proof.txt'], 'verified layer contents\\n');
  });
});
