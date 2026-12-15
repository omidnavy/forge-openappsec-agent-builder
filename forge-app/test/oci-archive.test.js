import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectOciArchiveBytes } from '../src/oci-archive.js';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const desc = (b, mediaType) => ({ mediaType, digest: 'sha256:' + sha(b), size: b.length });
function tar(files) {
  const out = [];
  for (const [name, data, type = '0'] of files) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100, 8, 'ascii'); h.write('0000000\0', 108, 8, 'ascii');
    h.write('0000000\0', 116, 8, 'ascii'); h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii'); h.fill(32, 148, 156); h[156] = type.charCodeAt(0);
    h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
    let sum = 0; for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    out.push(h, data); const pad = (512 - data.length % 512) % 512; if (pad) out.push(Buffer.alloc(pad));
  }
  out.push(Buffer.alloc(1024)); return Buffer.concat(out);
}
function archive({ tamper = false, omitLayer = false, badDiffIds = false, platformMismatch = false } = {}) {
  const layer = Buffer.from('small layer');
  const diffId = 'sha256:' + sha(layer);
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: badDiffIds ? [] : [diffId] }, config: {} }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: desc(config, 'application/vnd.oci.image.config.v1+json'), layers: [desc(layer, 'application/vnd.oci.image.layer.v1.tar')] }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ ...desc(manifest, 'application/vnd.oci.image.manifest.v1+json'), platform: { os: 'linux', architecture: platformMismatch ? 'arm64' : 'amd64' } }] }));
  const files = [['oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}')], ['index.json', index], ['blobs/sha256/' + sha(manifest), manifest], ['blobs/sha256/' + sha(config), config]];
  if (!omitLayer) files.push(['blobs/sha256/' + sha(layer), tamper ? Buffer.from('tampered!!!') : layer]);
  return tar(files);
}
test('validates OCI layout, manifest, config and layer digests', () => {
  const result = inspectOciArchiveBytes(archive());
  assert.equal(result.format, 'oci-image-layout'); assert.equal(result.manifest_count, 1); assert.match(result.archive_sha256, /^[a-f0-9]{64}$/);
});
test('rejects a referenced blob with a bad digest', () => assert.throws(() => inspectOciArchiveBytes(archive({ tamper: true })), /digest mismatch/));
test('rejects missing referenced blobs', () => assert.throws(() => inspectOciArchiveBytes(archive({ omitLayer: true })), /missing referenced blob/));
test('rejects arbitrary non-empty files', () => assert.throws(() => inspectOciArchiveBytes(Buffer.from('not an OCI tar')), /Invalid OCI archive/));
test('rejects path traversal and tar links', () => {
  assert.throws(() => inspectOciArchiveBytes(tar([['../oci-layout', Buffer.from('{}')], ['index.json', Buffer.from('{}')]])), /unsafe tar path/);
  assert.throws(() => inspectOciArchiveBytes(tar([['oci-layout', Buffer.from('{}'), '2'], ['index.json', Buffer.from('{}')]])), /links and special tar entries/);
});


test('streaming file verifier matches the in-memory verifier without materializing layers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-stream-'));
  const file = join(directory, 'image.oci.tar');
  try {
    const bytes = archive();
    await writeFile(file, bytes);
    const streamed = await inspectOciArchiveFile(file);
    const buffered = inspectOciArchiveBytes(bytes);
    assert.deepEqual(streamed, buffered);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('streaming file verifier rejects same-size blob digest corruption', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-stream-'));
  const file = join(directory, 'bad.oci.tar');
  try {
    await writeFile(file, archive({ tamper: true }));
    await assert.rejects(() => inspectOciArchiveFile(file), /digest mismatch/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validates image config layer diff IDs and platform against the OCI index', () => {
  assert.throws(() => inspectOciArchiveBytes(archive({ badDiffIds: true })), /rootfs diff_ids/);
  assert.throws(() => inspectOciArchiveBytes(archive({ platformMismatch: true })), /platform does not match/);
});
