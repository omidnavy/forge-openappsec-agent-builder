import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectOciArchiveBytes } from '../src/oci-archive.js';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const desc = (b, mediaType) => ({ mediaType, digest: 'sha256:' + sha(b), size: b.length });
function base256(value, negative = false) {
  let remaining = BigInt(value);
  const bytes = Buffer.alloc(12);
  for (let i = bytes.length - 1; i >= 0; i--) { bytes[i] = Number(remaining & 0xffn); remaining >>= 8n; }
  if (remaining !== 0n) throw new Error('test value does not fit base-256 field');
  bytes[0] |= 0x80;
  if (negative) bytes[0] |= 0x40;
  return bytes;
}
function tar(files) {
  const out = [];
  const makeHeader = (name, size, type = '0') => {
    const h = Buffer.alloc(512);
    if (Buffer.isBuffer(name)) name.copy(h, 0, 0, 100); else h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100, 8, 'ascii'); h.write('0000000\0', 108, 8, 'ascii');
    h.write('0000000\0', 116, 8, 'ascii');
    if (Buffer.isBuffer(size)) size.copy(h, 124, 0, 12);
    else h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii'); h.fill(32, 148, 156); h[156] = type.charCodeAt(0);
    h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
    let sum = 0; for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return h;
  };
  const pushEntry = (name, data, type = '0', headerSize = data.length) => {
    out.push(makeHeader(name, headerSize, type), data);
    const padding = (512 - data.length % 512) % 512;
    if (padding) out.push(Buffer.alloc(padding));
  };
  for (const [name, data, type = '0', headerSize = data.length] of files) {
    if (typeof headerSize === 'number' && headerSize !== data.length) {
      const body = `size=${data.length}\n`;
      let length = Buffer.byteLength(body) + 2;
      while (true) {
        const next = Buffer.byteLength(String(length)) + 1 + Buffer.byteLength(body);
        if (next === length) break;
        length = next;
      }
      const pax = Buffer.from(`${length} ${body}`);
      pushEntry('PaxHeaders.0/entry', pax, 'x');
    }
    pushEntry(name, data, type, headerSize);
  }
  out.push(Buffer.alloc(1024)); return Buffer.concat(out);
}
function paxRecord(key, value) {
  const body = Buffer.concat([Buffer.from(key + '='), Buffer.isBuffer(value) ? value : Buffer.from(String(value)), Buffer.from('\n')]);
  let length = body.length + 2;
  while (true) {
    const next = Buffer.byteLength(String(length)) + 1 + body.length;
    if (next === length) break;
    length = next;
  }
  return Buffer.concat([Buffer.from(length + ' '), body]);
}
function archive({ tamper = false, omitLayer = false, badDiffIds = false, platformMismatch = false, paxSizeOverride = false, base256LayerSize = false, dotPaths = false, extraEntries = [] } = {}) {
  const layer = Buffer.from('small layer');
  const diffId = 'sha256:' + sha(layer);
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: badDiffIds ? [] : [diffId] }, config: {} }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: desc(config, 'application/vnd.oci.image.config.v1+json'), layers: [desc(layer, 'application/vnd.oci.image.layer.v1.tar')] }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ ...desc(manifest, 'application/vnd.oci.image.manifest.v1+json'), platform: { os: 'linux', architecture: platformMismatch ? 'arm64' : 'amd64' } }] }));
  const files = [['oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}')], ['index.json', index, '0', paxSizeOverride ? 1 : index.length], ['blobs/sha256/' + sha(manifest), manifest], ['blobs/sha256/' + sha(config), config]];
  if (!omitLayer) files.push(['blobs/sha256/' + sha(layer), tamper ? Buffer.from('tampered!!!') : layer, '0', base256LayerSize ? base256(layer.length) : layer.length]);
  if (dotPaths) {
    files.unshift(['./', Buffer.alloc(0), '5']);
    for (const entry of files.slice(1)) entry[0] = './' + entry[0];
  }
  files.push(...extraEntries);
  return tar(files);
}

test('supports base-256 TAR entry sizes in buffered and streaming OCI archive readers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const bytes = archive({ base256LayerSize: true });
  assert.equal(inspectOciArchiveBytes(bytes).manifest_count, 1);
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-base256-'));
  const file = join(directory, 'image.oci.tar');
  try {
    await writeFile(file, bytes);
    assert.deepEqual(await inspectOciArchiveFile(file), inspectOciArchiveBytes(bytes));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects negative and unsafe base-256 TAR sizes in both OCI archive readers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const invalid = [
    archive({ extraEntries: [['negative', Buffer.alloc(0), '0', base256(0, true)]] }),
    archive({ extraEntries: [['unsafe', Buffer.alloc(0), '0', base256(BigInt(Number.MAX_SAFE_INTEGER) + 1n)]] }),
  ];
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-base256-invalid-'));
  try {
    for (let i = 0; i < invalid.length; i++) {
      const bytes = invalid[i];
      assert.throws(() => inspectOciArchiveBytes(bytes), /negative tar entry size|tar entry size too large/);
      const file = join(directory, `invalid-${i}.oci.tar`);
      await writeFile(file, bytes);
      await assert.rejects(() => inspectOciArchiveFile(file), /negative tar entry size|tar entry size too large/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('supports POSIX PAX size overrides in buffered and streaming OCI archive readers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const bytes = archive({ paxSizeOverride: true });
  assert.equal(inspectOciArchiveBytes(bytes).manifest_count, 1);
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-pax-'));
  const file = join(directory, 'image.oci.tar');
  try {
    await writeFile(file, bytes);
    assert.deepEqual(await inspectOciArchiveFile(file), inspectOciArchiveBytes(bytes));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('accepts conventional leading ./ paths and a root directory entry', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const bytes = archive({ dotPaths: true });
  assert.equal(inspectOciArchiveBytes(bytes).manifest_count, 1);
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-dotpath-'));
  const file = join(directory, 'image.oci.tar');
  try {
    await writeFile(file, bytes);
    assert.deepEqual(await inspectOciArchiveFile(file), inspectOciArchiveBytes(bytes));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('accepts explicit directory entries for existing and future children', async () => {
  const bytes = archive({ extraEntries: [
    ['blobs/', Buffer.alloc(0), '5'],
    ['blobs/sha256/', Buffer.alloc(0), '5'],
    ['future/', Buffer.alloc(0), '5'],
    ['future/child', Buffer.from('child')]
  ] });
  assert.equal(inspectOciArchiveBytes(bytes).manifest_count, 1);
});

test('rejects duplicate normalized paths and file-directory collisions in both readers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const invalid = [
    archive({ extraEntries: [['./oci-layout', Buffer.from('duplicate')]] }),
    archive({ extraEntries: [['conflict', Buffer.from('file')], ['conflict/child', Buffer.from('child')]] }),
    archive({ extraEntries: [['conflict/child', Buffer.from('child')], ['conflict', Buffer.from('file')]] }),
    archive({ extraEntries: [['same-path/', Buffer.alloc(0), '5'], ['same-path', Buffer.from('file')]] }),
    archive({ extraEntries: [['same-path', Buffer.from('file')], ['same-path/', Buffer.alloc(0), '5']] })
  ];
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-path-collision-'));
  try {
    for (let i = 0; i < invalid.length; i++) {
      const bytes = invalid[i];
      assert.throws(() => inspectOciArchiveBytes(bytes), /duplicate tar path|non-directory parent|conflicts with a directory/);
      const file = join(directory, `invalid-${i}.oci.tar`);
      await writeFile(file, bytes);
      await assert.rejects(() => inspectOciArchiveFile(file), /duplicate tar path|non-directory parent|conflicts with a directory/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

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

test('validates PAX UTF-8, path safety, charset and metadata precedence in both archive readers', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectOciArchiveFile } = await import('../src/oci-archive.js');
  const directory = await mkdtemp(join(tmpdir(), 'forge-oci-pax-parity-'));
  let counter = 0;
  async function both(bytes, expected) {
    if (expected) assert.throws(() => inspectOciArchiveBytes(bytes), expected);
    else assert.equal(inspectOciArchiveBytes(bytes).manifest_count, 1);
    const file = join(directory, `case-${counter++}.oci.tar`);
    await writeFile(file, bytes);
    if (expected) await assert.rejects(() => inspectOciArchiveFile(file), expected);
    else assert.equal((await inspectOciArchiveFile(file)).manifest_count, 1);
  }
  try {
    await both(archive({ extraEntries: [
      ['PaxHeaders/bad', paxRecord('path', Buffer.from([0xff])), 'x'],
      ['extra', Buffer.from('x')]
    ] }), /invalid UTF-8 PAX metadata/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/empty', paxRecord('path', ''), 'x'],
      ['extra', Buffer.from('x')]
    ] }), /unsafe tar path/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/nul', paxRecord('path', Buffer.from([0x61, 0x00, 0x62])), 'x'],
      ['extra', Buffer.from('x')]
    ] }), /unsafe tar path/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/charset', paxRecord('hdrcharset', 'BINARY'), 'x'],
      ['extra', Buffer.from('x')]
    ] }), /unsupported PAX hdrcharset/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/charset', paxRecord('hdrcharset', 'ISO-IR 10646 2000 UTF-8'), 'x'],
      ['extra', Buffer.from('x')]
    ] }));
    await both(archive({ extraEntries: [
      ['PaxHeaders/global', paxRecord('path', 'oci-layout'), 'g'],
      ['PaxHeaders/global-clear', paxRecord('path', ''), 'g'],
      ['fresh-extra', Buffer.from('x')]
    ] }));
    await both(archive({ extraEntries: [
      ['PaxHeaders/first', paxRecord('path', 'somewhere'), 'x'],
      ['PaxHeaders/second', paxRecord('path', 'oci-layout'), 'x'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /duplicate tar path/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/local', paxRecord('path', 'oci-layout'), 'x'],
      ['PaxHeaders/local-merge', paxRecord('hdrcharset', 'ISO-IR 10646 2000 UTF-8'), 'x'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /duplicate tar path/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/local', paxRecord('path', 'oci-layout'), 'x'],
      ['PaxHeaders/gnu', Buffer.from('gnu-name\0'), 'L'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /duplicate tar path/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/gnu-valid', Buffer.from('gnu-name\0'), 'L'],
      ['fresh-extra', Buffer.from('x')]
    ] }));
    await both(archive({ extraEntries: [
      ['PaxHeaders/local-empty', paxRecord('path', 'oci-layout'), 'x'],
      ['PaxHeaders/local-empty-override', paxRecord('path', ''), 'x'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /unsafe tar path/);
    await both(archive({ extraEntries: [
      [Buffer.from([0xff]), Buffer.from('x')]
    ] }), /invalid UTF-8 TAR field/);
    const badPrefix = tar([['fresh-extra', Buffer.from('x')]]);
    badPrefix[345] = 0xff;
    badPrefix.fill(32, 148, 156);
    let prefixChecksum = 0;
    for (const byte of badPrefix.subarray(0, 512)) prefixChecksum += byte;
    badPrefix.write(prefixChecksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    await both(badPrefix, /invalid UTF-8 TAR field/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/gnu-bad', Buffer.from([0xff]), 'L'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /invalid UTF-8 GNU long name/);
    await both(archive({ extraEntries: [
      ['PaxHeaders/gnu-link-bad', Buffer.from([0xff]), 'K'],
      ['fresh-extra', Buffer.from('x')]
    ] }), /invalid UTF-8 GNU long link/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
