import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { applyOciLayerTarStream, resolveOciRootfsPath } from '../src/oci-rootfs.js';

function tarHeader(name, size, type = '0', link = '', prefix = '') {
  const header = Buffer.alloc(512);
  if (Buffer.isBuffer(name)) name.copy(header, 0, 0, 100);
  else header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  if (Buffer.isBuffer(size)) size.copy(header, 124, 0, 12);
  else header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  if (Buffer.isBuffer(link)) link.copy(header, 157, 0, 100);
  else header.write(link, 157, 100, 'utf8');
  if (Buffer.isBuffer(prefix)) prefix.copy(header, 345, 0, 155);
  else header.write(prefix, 345, 155, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function base256(value, negative = false) {
  let remaining = BigInt(value);
  const bytes = Buffer.alloc(12);
  for (let i = bytes.length - 1; i >= 0; i--) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  if (remaining !== 0n) throw new Error('test value does not fit base-256 field');
  bytes[0] |= 0x80;
  if (negative) bytes[0] |= 0x40;
  return bytes;
}

function pad(data) {
  const padding = (512 - data.length % 512) % 512;
  return padding ? [data, Buffer.alloc(padding)] : [data];
}
function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (true) {
    const next = Buffer.byteLength(String(length)) + 1 + Buffer.byteLength(body);
    if (next === length) return Buffer.from(`${length} ${body}`);
    length = next;
  }
}
function paxRawRecord(key, value) {
  const body = Buffer.concat([Buffer.from(key + '='), value, Buffer.from('\n')]);
  let length = body.length + 2;
  while (true) {
    const next = Buffer.byteLength(String(length)) + 1 + body.length;
    if (next === length) return Buffer.concat([Buffer.from(length + ' '), body]);
    length = next;
  }
}
function tarWithRawPax(data, entry = {}) {
  const { name = 'fallback', type = '0', link = '' } = entry;
  const payload = entry.data ?? (type === '2' || type === '1' ? Buffer.alloc(0) : Buffer.from('x'));
  return Buffer.concat([
    tarHeader('PaxHeaders.0/entry', data.length, 'x'), ...pad(data),
    tarHeader(name, payload.length, type, link), ...pad(payload), Buffer.alloc(1024),
  ]);
}
function tarWithPaxSize(name, headerSize, data) {
  const pax = paxRecord('size', data.length);
  return Buffer.concat([
    tarHeader('PaxHeaders.0/entry', pax.length, 'x'), ...pad(pax),
    tarHeader(name, headerSize), ...pad(data), Buffer.alloc(1024),
  ]);
}
function tarWithPaxRecord(key, value, entry = {}) {
  const pax = paxRecord(key, value);
  const { name = 'fallback', type = '0', link = '' } = entry;
  const data = entry.data ?? (type === '2' || type === '1' ? Buffer.alloc(0) : Buffer.from('x'));
  return Buffer.concat([
    tarHeader('PaxHeaders.0/entry', pax.length, 'x'), ...pad(pax),
    tarHeader(name, data.length, type, link), ...pad(data), Buffer.alloc(1024),
  ]);
}
function tarWithGlobalPaxRecords(records, entries) {
  const blocks = [];
  for (const [key, value] of records) {
    const pax = paxRecord(key, value);
    blocks.push(tarHeader('GlobalHead.0/entry', pax.length, 'g'), ...pad(pax));
  }
  for (const entry of entries) {
    const { name, type = '0', link = '', data = Buffer.alloc(0) } = entry;
    blocks.push(tarHeader(name, data.length, type, link), ...pad(data));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
function tarWithSingleGlobalPaxHeader(records, entries) {
  const data = Buffer.concat(records.map(([key, value]) => paxRecord(key, value)));
  const blocks = [tarHeader('GlobalHead.0/entry', data.length, 'g'), ...pad(data)];
  for (const entry of entries) {
    const { name, type = '0', link = '', data: payload = Buffer.alloc(0) } = entry;
    blocks.push(tarHeader(name, payload.length, type, link), ...pad(payload));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

function tarWithMultipleLocalPaxHeaders(headers, entry) {
  const blocks = [];
  for (const records of headers) {
    const data = Buffer.concat(records.map(([key, value]) => paxRecord(key, value)));
    blocks.push(tarHeader('PaxHeaders.0/entry', data.length, 'x'), ...pad(data));
  }
  const { name, type = '0', link = '', data = Buffer.alloc(0) } = entry;
  blocks.push(tarHeader(name, data.length, type, link), ...pad(data), Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function tarWithPaxAndGnuLongName({ global = [], local = [], longName = null, longLink = null, entry }) {
  const blocks = [];
  for (const [key, value] of global) {
    const data = paxRecord(key, value);
    blocks.push(tarHeader('GlobalHead.0/entry', data.length, 'g'), ...pad(data));
  }
  if (local.length) {
    const data = Buffer.concat(local.map(([key, value]) => paxRecord(key, value)));
    blocks.push(tarHeader('PaxHeaders.0/entry', data.length, 'x'), ...pad(data));
  }
  if (longName !== null) {
    const data = Buffer.from(longName + '\0');
    blocks.push(tarHeader('././@LongLink', data.length, 'L'), ...pad(data));
  }
  if (longLink !== null) {
    const data = Buffer.from(longLink + '\0');
    blocks.push(tarHeader('././@LongLink', data.length, 'K'), ...pad(data));
  }
  const { name, type = '0', link = '', data = Buffer.alloc(0) } = entry;
  blocks.push(tarHeader(name, data.length, type, link), ...pad(data), Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function tar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const { name, data = Buffer.alloc(0), type = '0', link = '' } = entry;
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header[156] = type.charCodeAt(0);
    header.write(link, 157, 100, 'utf8');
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
const apply = (bytes, rootfs = new Map(), options = {}) => applyOciLayerTarStream(Readable.from([bytes]), rootfs, options);


test('accepts positive base-256 TAR entry sizes and preserves stream alignment', async () => {
  const payload = Buffer.alloc(513, 0x61);
  const archive = Buffer.concat([
    tarHeader('large.bin', base256(payload.length)), ...pad(payload),
    tarHeader('after.bin', 1), ...pad(Buffer.from('x')),
    Buffer.alloc(1024),
  ]);
  const rootfs = await apply(archive);
  assert.deepEqual(rootfs.get('large.bin'), { type: 'file', size: 513 });
  assert.deepEqual(rootfs.get('after.bin'), { type: 'file', size: 1 });
});

test('rejects negative and unsafe base-256 TAR entry sizes', async () => {
  const negative = Buffer.concat([
    tarHeader('negative.bin', base256(0, true)), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(negative), /negative TAR entry size/);

  const unsafe = Buffer.concat([
    tarHeader('unsafe.bin', base256(BigInt(Number.MAX_SAFE_INTEGER) + 1n)), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(unsafe), /TAR entry size exceeds safe integer range/);
});

test('accepts harmless leading ./ TAR paths and the root directory entry', async () => {
  const rootfs = await apply(tar([
    { name: './', type: '5' },
    { name: './usr/', type: '5' },
    { name: './usr/include/zlib.h', data: Buffer.from('header') },
  ]));
  assert.equal(rootfs.get('usr').type, 'directory');
  assert.deepEqual(rootfs.get('usr/include/zlib.h'), { type: 'file', size: 6 });
  assert.equal(resolveOciRootfsPath(rootfs, './usr/include/zlib.h').path, 'usr/include/zlib.h');
});

test('continues rejecting embedded dot components and traversal after a leading ./', async () => {
  await assert.rejects(apply(tar([{ name: './usr/../escape', data: Buffer.from('x') }])), /unsafe path/);
  await assert.rejects(apply(tar([{ name: 'usr/./include/header.h', data: Buffer.from('x') }])), /unsafe path/);
  await assert.rejects(apply(tar([{ name: './', data: Buffer.from('x') }])), /root path may only be represented by a directory entry/);
});

test('accepts explicit directories before or after their children', async () => {
  const rootfs = await apply(tar([
    { name: 'before/', type: '5' },
    { name: 'before/child', data: Buffer.from('x') },
    { name: 'after/child', data: Buffer.from('y') },
    { name: 'after/', type: '5' },
  ]));
  assert.equal(rootfs.get('before').type, 'directory');
  assert.equal(rootfs.get('after').type, 'directory');
  assert.equal(rootfs.get('before/child').type, 'file');
  assert.equal(rootfs.get('after/child').type, 'file');
});

test('rejects duplicate normalized paths and file-directory collisions within one layer', async () => {
  const invalid = [
    tar([{ name: 'usr/include/header.h', data: Buffer.from('a') }, { name: './usr/include/header.h', data: Buffer.from('b') }]),
    tar([{ name: 'blocked', data: Buffer.from('file') }, { name: 'blocked/child', data: Buffer.from('child') }]),
    tar([{ name: 'blocked/child', data: Buffer.from('child') }, { name: 'blocked', data: Buffer.from('file') }]),
    tar([{ name: 'same/', type: '5' }, { name: 'same', data: Buffer.from('file') }]),
    tar([{ name: 'same', data: Buffer.from('file') }, { name: 'same/', type: '5' }]),
    tar([{ name: 'link', type: '2', link: 'target' }, { name: 'link/child', data: Buffer.from('child') }]),
  ];
  for (const bytes of invalid) {
    await assert.rejects(apply(bytes), /duplicate path within layer|non-directory parent|conflicts with a directory|conflicts with a non-directory/);
  }
});

test('honors PAX size overrides when reading layer entries', async () => {
  const data = Buffer.from('payload-with-pax-size');
  const bytes = tarWithPaxSize('usr/share/forge/pax-size.txt', 1, data);
  const rootfs = await apply(bytes);
  assert.deepEqual(rootfs.get('usr/share/forge/pax-size.txt'), {
    type: 'file', size: data.length,
  });
});

test('empty global PAX values remove previously set path and linkpath keywords', async () => {
  const bytes = tarWithGlobalPaxRecords([
    ['path', 'global-path'], ['path', ''],
    ['linkpath', 'global-target'], ['linkpath', ''],
  ], [
    { name: 'header-file', data: Buffer.from('x') },
    { name: 'header-symlink', type: '2', link: 'header-target' },
  ]);
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('header-file')?.type, 'file');
  assert.equal(rootfs.has('global-path'), false);
  assert.deepEqual(rootfs.get('header-symlink'), {
    type: 'symlink', size: 0, link: 'header-target',
  });
});

test('rejects empty PAX path and linkpath overrides instead of falling back to TAR headers', async () => {
  await assert.rejects(apply(tarWithPaxRecord('path', '', {
    name: 'fallback/file', data: Buffer.from('x'),
  })), /unsafe path/);
  await assert.rejects(apply(tarWithPaxRecord('linkpath', '', {
    name: 'link', type: '2', link: 'fallback-target',
  })), /unsafe symlink target/);
  await assert.rejects(apply(tarWithPaxRecord('linkpath', '', {
    name: 'link', type: '1', link: 'fallback-target',
  })), /unsafe path/);
});

test('rejects NUL bytes in PAX paths and link targets', async () => {
  await assert.rejects(apply(tarWithPaxRecord('path', 'bad\\0path')), /unsafe path/);
  await assert.rejects(apply(tarWithPaxRecord('linkpath', 'bad\\0target', {
    name: 'dir/link', type: '2',
  })), /unsafe symlink target/);
  await assert.rejects(apply(tarWithPaxRecord('linkpath', 'bad\\0target', {
    name: 'hardlink', type: '1',
  })), /unsafe path/);
});

test('rejects malformed UTF-8 in PAX metadata instead of replacing bytes', async () => {
  const invalid = paxRawRecord('path', Buffer.from([0xc3, 0x28]));
  await assert.rejects(apply(tarWithRawPax(invalid)), /invalid UTF-8 PAX metadata/);
});

test('rejects unsupported PAX hdrcharset values instead of mis-decoding paths', async () => {
  const data = Buffer.concat([
    paxRecord('hdrcharset', 'BINARY'),
    paxRecord('path', 'encoded/path'),
  ]);
  await assert.rejects(apply(tarWithRawPax(data)), /unsupported PAX hdrcharset: BINARY/);
});

test('accepts the explicitly declared POSIX UTF-8 PAX character set', async () => {
  const data = Buffer.concat([
    paxRecord('hdrcharset', 'ISO-IR 10646 2000 UTF-8'),
    paxRecord('path', 'encoded/path'),
  ]);
  const rootfs = await apply(tarWithRawPax(data));
  assert.equal(rootfs.get('encoded/path')?.type, 'file');
});

test('the last duplicate keyword in a local PAX header takes precedence', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    local: [['path', 'first/path'], ['path', 'last/path']],
    entry: { name: 'header/path', data: Buffer.from('x') },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('last/path')?.type, 'file');
  assert.equal(rootfs.has('first/path'), false);
  assert.equal(rootfs.has('header/path'), false);
});

test('the last duplicate keyword in a global PAX header takes precedence', async () => {
  const bytes = tarWithSingleGlobalPaxHeader([
    ['path', 'first/global-path'],
    ['path', 'last/global-path'],
  ], [{ name: 'header/path', data: Buffer.from('x') }]);
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('last/global-path')?.type, 'file');
  assert.equal(rootfs.has('first/global-path'), false);
  assert.equal(rootfs.has('header/path'), false);
});

test('later global PAX headers update only the keywords they provide', async () => {
  const first = Buffer.concat([
    paxRecord('path', 'first/global-path'),
    paxRecord('linkpath', 'global-target'),
  ]);
  const second = paxRecord('path', 'last/global-path');
  const bytes = Buffer.concat([
    tarHeader('GlobalHead.0/entry', first.length, 'g'), ...pad(first),
    tarHeader('header-file', 1), ...pad(Buffer.from('x')),
    tarHeader('GlobalHead.0/entry', second.length, 'g'), ...pad(second),
    tarHeader('header-link', 0, '2', 'header-target'),
    Buffer.alloc(1024),
  ]);
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('first/global-path')?.type, 'file');
  assert.deepEqual(rootfs.get('last/global-path'), {
    type: 'symlink', size: 0, link: 'last/global-target',
  });
});

test('consecutive local PAX headers retain non-conflicting earlier keywords', async () => {
  const bytes = tarWithMultipleLocalPaxHeaders([
    [['path', 'local/file']],
    [['linkpath', 'local-target']],
  ], { name: 'header-file', type: '2', link: 'header-target' });
  const rootfs = await apply(bytes);
  assert.deepEqual(rootfs.get('local/file'), {
    type: 'symlink', size: 0, link: 'local/local-target',
  });
  assert.equal(rootfs.has('header-file'), false);
});

test('the last conflicting value across consecutive local PAX headers wins', async () => {
  const bytes = tarWithMultipleLocalPaxHeaders([
    [['path', 'first/path']],
    [['path', 'last/path']],
  ], { name: 'header/path', data: Buffer.from('x') });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('last/path')?.type, 'file');
  assert.equal(rootfs.has('first/path'), false);
  assert.equal(rootfs.has('header/path'), false);
});

test('an empty local PAX value remains authoritative across consecutive headers', async () => {
  const bytes = tarWithMultipleLocalPaxHeaders([
    [['path', 'first/path']],
    [['path', '']],
  ], { name: 'header/path', data: Buffer.from('x') });
  await assert.rejects(apply(bytes), /unsafe path/);
});

test('local PAX path and linkpath override inherited global values', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    global: [['path', 'global/file'], ['linkpath', 'global-target']],
    local: [['path', 'local/file'], ['linkpath', 'local-target']],
    entry: { name: 'header-file', type: '2', link: 'header-target' },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.has('global/file'), false);
  assert.equal(rootfs.get('local/file')?.type, 'symlink');
  assert.equal(rootfs.get('local/file')?.link, 'local/local-target');
});

test('PAX path takes precedence over GNU long-name metadata', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    local: [['path', 'pax-selected/path']],
    longName: 'gnu-selected/path',
    entry: { name: 'header/path', data: Buffer.from('x') },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('pax-selected/path')?.type, 'file');
  assert.equal(rootfs.has('gnu-selected/path'), false);
  assert.equal(rootfs.has('header/path'), false);
});

test('GNU long-name metadata overrides the TAR header when PAX path is absent', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    longName: 'gnu-selected/path',
    entry: { name: 'header/path', data: Buffer.from('x') },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('gnu-selected/path')?.type, 'file');
  assert.equal(rootfs.has('header/path'), false);
});

test('PAX linkpath takes precedence over GNU long-link metadata', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    local: [['linkpath', 'pax-target']],
    longLink: 'gnu-target',
    entry: { name: 'dir/link', type: '2', link: 'header-target' },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('dir/link')?.link, 'dir/pax-target');
});

test('trims a trailing newline from GNU long-name metadata', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    longName: 'gnu-selected/path\\n',
    entry: { name: 'header/path', data: Buffer.from('x') },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('gnu-selected/path')?.type, 'file');
  assert.equal(rootfs.has('gnu-selected/path\\n'), false);
});

test('GNU long-link metadata overrides the TAR header when PAX linkpath is absent', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    longLink: 'gnu-target',
    entry: { name: 'dir/link', type: '2', link: 'header-target' },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('dir/link')?.link, 'dir/gnu-target');
});

test('trims a trailing newline from GNU long-link metadata', async () => {
  const bytes = tarWithPaxAndGnuLongName({
    longLink: 'gnu-target\\n',
    entry: { name: 'dir/link', type: '2', link: 'header-target' },
  });
  const rootfs = await apply(bytes);
  assert.equal(rootfs.get('dir/link')?.link, 'dir/gnu-target');
});

test('indexes regular files without retaining their payload bytes', async () => {
  const rootfs = await apply(tar([{ name: 'usr/include/zlib.h', data: Buffer.from('header') }]));
  assert.deepEqual(rootfs.get('usr/include/zlib.h'), { type: 'file', size: 6 });
});

test('captures only allowlisted files within their byte limit', async () => {
  const rootfs = await apply(tar([
    { name: 'opt/forge/metadata.json', data: Buffer.from('{"ok":true}') },
    { name: 'var/large.bin', data: Buffer.alloc(4096, 1) },
  ]), new Map(), { captureFiles: { '/opt/forge/metadata.json': 64 } });
  assert.equal(rootfs.get('opt/forge/metadata.json').content.toString(), '{"ok":true}');
  assert.equal(Object.hasOwn(rootfs.get('var/large.bin'), 'content'), false);
  await assert.rejects(apply(tar([{ name: 'opt/forge/metadata.json', data: Buffer.alloc(65) }]), new Map(), { captureFiles: { '/opt/forge/metadata.json': 64 } }), /exceeds configured limit/);
});

test('applies whiteouts to remove lower-layer paths and descendants', async () => {
  const rootfs = await apply(tar([{ name: 'etc/old.conf', data: Buffer.from('old') }, { name: 'etc/dir/child', data: Buffer.from('x') }]));
  await apply(tar([{ name: 'etc/.wh.old.conf' }]), rootfs);
  assert.equal(rootfs.has('etc/old.conf'), false);
  await apply(tar([{ name: 'etc/.wh.dir' }]), rootfs);
  assert.equal(rootfs.has('etc/dir/child'), false);
});

test('applies opaque whiteouts to hide lower directory contents but keeps same-layer additions', async () => {
  const rootfs = await apply(tar([{ name: 'etc/old.conf', data: Buffer.from('old') }, { name: 'etc/sub/old.conf', data: Buffer.from('old') }]));
  await apply(tar([{ name: 'etc/.wh..wh..opq' }, { name: 'etc/new.conf', data: Buffer.from('new') }]), rootfs);
  assert.equal(rootfs.has('etc/old.conf'), false);
  assert.equal(rootfs.has('etc/sub/old.conf'), false);
  assert.equal(rootfs.has('etc/new.conf'), true);
});

test('resolves safe symlink and hardlink chains to regular files', async () => {
  const rootfs = await apply(tar([
    { name: 'usr/lib/libz.so.1.4', data: Buffer.from('library') },
    { name: 'usr/lib/libz.so.1', type: '2', link: '/usr/lib/libz.so.1.4' },
    { name: 'usr/lib/libz-current', type: '1', link: 'usr/lib/libz.so.1.4' }
  ]));
  assert.equal(resolveOciRootfsPath(rootfs, 'usr/lib/libz.so.1').path, 'usr/lib/libz.so.1.4');
  assert.equal(resolveOciRootfsPath(rootfs, '/usr/lib/libz.so.1').path, 'usr/lib/libz.so.1.4');
  assert.equal(resolveOciRootfsPath(rootfs, 'usr/lib/libz-current').path, 'usr/lib/libz.so.1.4');
});



test('resolves files through absolute and relative symlinked parent directories', async () => {
  const rootfs = await apply(tar([
    { name: 'usr/lib/libz.so.1.4', data: Buffer.from('library') },
    { name: 'lib', type: '2', link: 'usr/lib' },
    { name: 'var/lib', type: '2', link: '../usr/lib' },
    { name: 'usr/local/lib64', type: '2', link: '../lib' },
  ]));
  assert.equal(resolveOciRootfsPath(rootfs, '/lib/libz.so.1.4').path, 'usr/lib/libz.so.1.4');
  assert.equal(resolveOciRootfsPath(rootfs, 'var/lib/libz.so.1.4').path, 'usr/lib/libz.so.1.4');
  assert.equal(resolveOciRootfsPath(rootfs, '/usr/local/lib64/libz.so.1.4').path, 'usr/lib/libz.so.1.4');
});

test('rejects cycles and non-directory parents encountered during path traversal', async () => {
  const cyclic = await apply(tar([
    { name: 'a', type: '2', link: 'b' },
    { name: 'b', type: '2', link: 'a' },
  ]));
  assert.throws(() => resolveOciRootfsPath(cyclic, 'a/file'), /link cycle/);
  const blocked = await apply(tar([{ name: 'regular', data: Buffer.from('x') }]));
  assert.throws(() => resolveOciRootfsPath(blocked, 'regular/child'), /parent is not a directory/);
});

test('replaces lower-layer directory trees with files and files with directories', async () => {
  const rootfs = await apply(tar([
    { name: 'etc', type: '5' },
    { name: 'etc/old.conf', data: Buffer.from('old') }
  ]));
  await apply(tar([{ name: 'etc', data: Buffer.from('now a file') }]), rootfs);
  assert.equal(rootfs.get('etc').type, 'file');
  assert.equal(rootfs.has('etc/old.conf'), false);

  const second = await apply(tar([{ name: 'var', data: Buffer.from('old file') }]));
  await apply(tar([{ name: 'var/log/app.log', data: Buffer.from('new child') }]), second);
  assert.equal(second.get('var').type, 'directory');
  assert.equal(second.get('var/log').type, 'directory');
  assert.equal(second.get('var/log/app.log').type, 'file');
});

test('rejects symlinks escaping root and dangling or cyclic links', async () => {
  await assert.rejects(() => apply(tar([{ name: 'escape', type: '2', link: '../../../etc/passwd' }])), /symlink escapes rootfs/);
  const dangling = await apply(tar([{ name: 'lib/missing', type: '2', link: 'absent' }]));
  assert.throws(() => resolveOciRootfsPath(dangling, 'lib/missing'), /missing rootfs path/);
  const cyclic = await apply(tar([{ name: 'lib/a', type: '2', link: 'b' }, { name: 'lib/b', type: '2', link: 'a' }]));
  assert.throws(() => resolveOciRootfsPath(cyclic, 'lib/a'), /link cycle/);
});


test('rejects malformed UTF-8 in TAR header names, prefixes, and link targets', async () => {
  const invalid = Buffer.from([0xc3, 0x28]);
  const badName = Buffer.concat([
    tarHeader(invalid, 1), ...pad(Buffer.from('x')), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(badName), /invalid UTF-8 TAR entry name/);

  const badPrefix = Buffer.concat([
    tarHeader('file', 1, '0', '', invalid), ...pad(Buffer.from('x')), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(badPrefix), /invalid UTF-8 TAR prefix/);

  const badLink = Buffer.concat([
    tarHeader('link', 0, '2', invalid), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(badLink), /invalid UTF-8 TAR link target/);
});

test('rejects malformed UTF-8 in GNU long-name and long-link metadata', async () => {
  const invalidName = Buffer.from([0xc3, 0x28, 0]);
  const badName = Buffer.concat([
    tarHeader('././@LongLink', invalidName.length, 'L'), ...pad(invalidName),
    tarHeader('fallback', 1), ...pad(Buffer.from('x')), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(badName), /invalid UTF-8 GNU long name/);

  const invalidLink = Buffer.from([0xc3, 0x28, 0]);
  const badLink = Buffer.concat([
    tarHeader('././@LongLink', invalidLink.length, 'K'), ...pad(invalidLink),
    tarHeader('link', 0, '2', 'fallback'), Buffer.alloc(1024),
  ]);
  await assert.rejects(apply(badLink), /invalid UTF-8 GNU long link/);
});

test('rejects unsafe archive paths and unsupported special entries', async () => {
  await assert.rejects(() => apply(tar([{ name: '../escape', data: Buffer.from('x') }])), /unsafe path/);
  await assert.rejects(() => apply(tar([{ name: 'device', type: '3' }])), /unsupported TAR entry type/);
});
