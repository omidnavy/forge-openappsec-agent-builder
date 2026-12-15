import { createHash } from 'node:crypto';
const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const INDEX = 'application/vnd.oci.image.index.v1+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
function fail(message) { throw new Error('Invalid OCI archive: ' + message); }
function field(b) { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); }
function octal(b, label) {
  const value = field(b).trim().replace(/\0/g, '');
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) fail('invalid tar ' + label);
  const n = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(n)) fail('tar ' + label + ' too large');
  return n;
}
function paxRecords(b) {
  const result = {};
  let offset = 0;
  while (offset < b.length) {
    const space = b.indexOf(32, offset);
    if (space < 0) fail('malformed PAX header');
    const raw = b.subarray(offset, space).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(raw)) fail('invalid PAX record length');
    const length = Number(raw), end = offset + length;
    if (!Number.isSafeInteger(length) || end > b.length || b[end - 1] !== 10) fail('truncated PAX record');
    const record = b.subarray(space + 1, end - 1).toString('utf8'), eq = record.indexOf('=');
    if (eq < 1) fail('invalid PAX key/value');
    result[record.slice(0, eq)] = record.slice(eq + 1);
    offset = end;
  }
  return result;
}
function safePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.startsWith('/')) fail('unsafe tar path');
  const parts = value.replace(/\/+$/, '').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('unsafe tar path: ' + value);
  return parts.join('/');
}
function readTar(archive) {
  const files = new Map();
  let offset = 0, zeros = 0, pax = {}, globalPax = {}, longName = null;
  while (offset + BLOCK <= archive.length) {
    const h = archive.subarray(offset, offset + BLOCK); offset += BLOCK;
    if (h.equals(ZERO)) { if (++zeros === 2) break; continue; }
    if (zeros) fail('data after tar end marker');
    const expected = octal(h.subarray(148, 156), 'checksum');
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== expected) fail('tar header checksum mismatch');
    const name = field(h.subarray(0, 100)), prefix = field(h.subarray(345, 500));
    const headerName = prefix ? prefix + '/' + name : name;
    const size = octal(h.subarray(124, 136), 'entry size');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + padded > archive.length) fail('truncated tar entry');
    const data = archive.subarray(offset, offset + size); offset += padded;
    if (type === 'x') { pax = paxRecords(data); continue; }
    if (type === 'g') { globalPax = { ...globalPax, ...paxRecords(data) }; continue; }
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, '').replace(/\n$/, ''); continue; }
    const meta = { ...globalPax, ...pax };
    pax = {};
    const path = safePath(meta.path || longName || headerName); longName = null;
    if (meta.size !== undefined && (!/^(0|[1-9][0-9]*)$/.test(meta.size) || Number(meta.size) !== size)) fail('PAX size mismatch');
    if (type === '5') { if (size) fail('directory entry has data'); continue; }
    if (type !== '0' && type !== '7') fail('links and special tar entries are forbidden');
    if (files.has(path)) fail('duplicate tar path: ' + path);
    files.set(path, Buffer.from(data));
  }
  if (zeros < 2) fail('tar end marker missing');
  if (archive.subarray(offset).some((byte) => byte !== 0)) fail('non-zero bytes after tar end marker');
  return files;
}
function checkDescriptor(d, label) {
  if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.mediaType !== 'string' || !d.mediaType || typeof d.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(d.digest) || !Number.isSafeInteger(d.size) || d.size < 0) fail('invalid ' + label + ' descriptor');
  return d;
}
function blob(files, d, label) {
  checkDescriptor(d, label);
  const path = 'blobs/sha256/' + d.digest.slice(7), bytes = files.get(path);
  if (!bytes) fail('missing referenced blob: ' + path);
  if (bytes.length !== d.size) fail('size mismatch for ' + path);
  if (createHash('sha256').update(bytes).digest('hex') !== d.digest.slice(7)) fail('digest mismatch for ' + path);
  return bytes;
}
function jsonBlob(files, d, label) {
  try { return JSON.parse(blob(files, d, label).toString('utf8')); }
  catch (error) { if (String(error.message).startsWith('Invalid OCI archive:')) throw error; fail(label + ' is not valid JSON'); }
}
function imageManifest(files, d, seen) {
  if (seen.has(d.digest)) return;
  seen.add(d.digest);
  const m = jsonBlob(files, d, 'image manifest');
  if (m.schemaVersion !== 2 || (m.mediaType && m.mediaType !== MANIFEST) || !m.config || !Array.isArray(m.layers)) fail('invalid OCI image manifest');
  if (m.config.mediaType !== 'application/vnd.oci.image.config.v1+json') fail('invalid OCI config mediaType');
  const config = jsonBlob(files, m.config, 'image config');
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('image config must be a JSON object');
  for (const layer of m.layers) {
    if (!layer || typeof layer.mediaType !== 'string' || !layer.mediaType.startsWith('application/vnd.oci.image.layer.')) fail('invalid OCI layer mediaType');
    blob(files, layer, 'image layer');
  }
  if (m.subject) blob(files, m.subject, 'image subject');
}
function nestedIndex(files, d, seen) {
  if (seen.has(d.digest)) return;
  seen.add(d.digest);
  const index = jsonBlob(files, d, 'nested image index');
  if (index.schemaVersion !== 2 || !Array.isArray(index.manifests)) fail('invalid nested OCI index');
  for (const item of index.manifests) {
    checkDescriptor(item, 'nested index');
    if (item.mediaType === INDEX) nestedIndex(files, item, seen);
    else if (item.mediaType === MANIFEST) imageManifest(files, item, seen);
    else fail('unsupported OCI index mediaType: ' + item.mediaType);
  }
}
export function inspectOciArchiveBytes(archive) {
  if (!Buffer.isBuffer(archive) || archive.length < BLOCK * 3) fail('archive is empty or too small');
  const files = readTar(archive), layoutBytes = files.get('oci-layout'), indexBytes = files.get('index.json');
  if (!layoutBytes || !indexBytes) fail('oci-layout or index.json missing');
  let layout, index;
  try { layout = JSON.parse(layoutBytes.toString('utf8')); index = JSON.parse(indexBytes.toString('utf8')); }
  catch { fail('layout or index JSON is malformed'); }
  if (!layout || layout.imageLayoutVersion !== '1.0.0') fail('unsupported OCI layout version');
  if (!index || index.schemaVersion !== 2 || !Array.isArray(index.manifests) || index.manifests.length === 0) fail('index.json must contain manifests');
  const seen = new Set();
  for (const item of index.manifests) {
    checkDescriptor(item, 'top-level index');
    if (item.mediaType === INDEX) nestedIndex(files, item, seen);
    else if (item.mediaType === MANIFEST) imageManifest(files, item, seen);
    else fail('unsupported top-level OCI mediaType: ' + item.mediaType);
  }
  return { format: 'oci-image-layout', layout_version: '1.0.0', manifest_count: seen.size, file_count: files.size, archive_size: archive.length, archive_sha256: createHash('sha256').update(archive).digest('hex') };
}
