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
  if (typeof config.os !== 'string' || !config.os || typeof config.architecture !== 'string' || !config.architecture) fail('image config must declare OS and architecture');
  if (!config.rootfs || config.rootfs.type !== 'layers' || !Array.isArray(config.rootfs.diff_ids) || config.rootfs.diff_ids.length !== m.layers.length || config.rootfs.diff_ids.some((id) => typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id))) fail('image config rootfs diff_ids do not match its layers');
  if (d.platform !== undefined) {
    const platform = d.platform;
    if (!platform || typeof platform !== 'object' || typeof platform.os !== 'string' || typeof platform.architecture !== 'string') fail('invalid image platform descriptor');
    if (platform.os !== config.os || platform.architecture !== config.architecture || (platform.variant !== undefined && platform.variant !== config.variant)) fail('image config platform does not match index descriptor');
  }
  for (const layer of m.layers) {
    if (!layer || !['application/vnd.oci.image.layer.v1.tar', 'application/vnd.oci.image.layer.v1.tar+gzip', 'application/vnd.oci.image.layer.v1.tar+zstd', 'application/vnd.oci.image.layer.nondistributable.v1.tar', 'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip', 'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd'].includes(layer.mediaType)) fail('invalid OCI layer mediaType');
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


// File-backed verifier: TAR payloads are indexed by offset and hashed in bounded
// chunks; only small OCI JSON documents are materialized in memory.
import { open as openFile } from 'node:fs/promises';

const STREAM_BLOCK = 512;
const STREAM_JSON_LIMIT = 16 * 1024 * 1024;
const STREAM_CHUNK = 1024 * 1024;

async function readAt(handle, position, length, fileSize) {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > fileSize) fail('truncated tar entry');
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (!bytesRead) fail('unexpected end of OCI archive');
    done += bytesRead;
  }
  return buffer;
}

async function hashRange(handle, position, length, fileSize) {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > fileSize) fail('blob range exceeds archive');
  const hash = createHash('sha256');
  let offset = 0;
  while (offset < length) {
    const size = Math.min(STREAM_CHUNK, length - offset);
    const chunk = await readAt(handle, position + offset, size, fileSize);
    hash.update(chunk);
    offset += size;
  }
  return hash.digest('hex');
}

async function hashWholeFile(handle, fileSize) {
  return hashRange(handle, 0, fileSize, fileSize);
}

async function readSmallRange(handle, position, length, fileSize, label) {
  if (length > STREAM_JSON_LIMIT) fail(label + ' exceeds the JSON size limit');
  return readAt(handle, position, length, fileSize);
}

async function indexTarFile(handle, fileSize) {
  const entries = new Map();
  let offset = 0, zeroBlocks = 0, pax = {}, globalPax = {}, longName = null;
  while (offset + STREAM_BLOCK <= fileSize) {
    const header = await readAt(handle, offset, STREAM_BLOCK, fileSize);
    offset += STREAM_BLOCK;
    if (header.equals(ZERO)) {
      if (++zeroBlocks === 2) break;
      continue;
    }
    if (zeroBlocks) fail('data after tar end marker');
    const expected = octal(header.subarray(148, 156), 'checksum');
    let sum = 0;
    for (let i = 0; i < STREAM_BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (sum !== expected) fail('tar header checksum mismatch');
    const name = field(header.subarray(0, 100)), prefix = field(header.subarray(345, 500));
    const headerName = prefix ? prefix + '/' + name : name;
    const size = octal(header.subarray(124, 136), 'entry size');
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataOffset = offset, padded = Math.ceil(size / STREAM_BLOCK) * STREAM_BLOCK;
    if (!Number.isSafeInteger(padded) || offset + padded > fileSize) fail('truncated tar entry');
    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > 1024 * 1024) fail('tar metadata entry exceeds size limit');
      const data = await readAt(handle, dataOffset, size, fileSize);
      if (type === 'x') pax = paxRecords(data);
      else if (type === 'g') globalPax = { ...globalPax, ...paxRecords(data) };
      else longName = data.toString('utf8').replace(/\0.*$/s, '').replace(/\n$/, '');
      offset += padded;
      continue;
    }
    const meta = { ...globalPax, ...pax };
    pax = {};
    const path = safePath(meta.path || longName || headerName);
    longName = null;
    if (meta.size !== undefined && (!/^(0|[1-9][0-9]*)$/.test(meta.size) || Number(meta.size) !== size)) fail('PAX size mismatch');
    if (type === '5') {
      if (size) fail('directory entry has data');
      offset += padded;
      continue;
    }
    if (type !== '0' && type !== '7') fail('links and special tar entries are forbidden');
    if (entries.has(path)) fail('duplicate tar path: ' + path);
    if (entries.size >= 1000000) fail('tar contains too many entries');
    entries.set(path, { offset: dataOffset, size });
    offset += padded;
  }
  if (zeroBlocks < 2) fail('tar end marker missing');
  // Tar padding after the two end blocks must be zero; inspect it without
  // allocating a buffer proportional to the archive.
  while (offset < fileSize) {
    const size = Math.min(STREAM_CHUNK, fileSize - offset);
    const tail = await readAt(handle, offset, size, fileSize);
    if (tail.some((byte) => byte !== 0)) fail('non-zero bytes after tar end marker');
    offset += size;
  }
  return entries;
}

function streamDescriptor(descriptor, label) {
  return checkDescriptor(descriptor, label);
}

async function streamBlob(handle, entries, descriptor, label, fileSize) {
  streamDescriptor(descriptor, label);
  const path = 'blobs/sha256/' + descriptor.digest.slice(7);
  const entry = entries.get(path);
  if (!entry) fail('missing referenced blob: ' + path);
  if (entry.size !== descriptor.size) fail('size mismatch for ' + path);
  const digest = await hashRange(handle, entry.offset, entry.size, fileSize);
  if (digest !== descriptor.digest.slice(7)) fail('digest mismatch for ' + path);
  return entry;
}

async function streamJsonBlob(handle, entries, descriptor, label, fileSize) {
  const entry = await streamBlob(handle, entries, descriptor, label, fileSize);
  try {
    return JSON.parse((await readSmallRange(handle, entry.offset, entry.size, fileSize, label)).toString('utf8'));
  } catch (error) {
    if (String(error.message).startsWith('Invalid OCI archive:')) throw error;
    fail(label + ' is not valid JSON');
  }
}

async function streamImageManifest(handle, entries, descriptor, seen, fileSize) {
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const manifest = await streamJsonBlob(handle, entries, descriptor, 'image manifest', fileSize);
  if (manifest.schemaVersion !== 2 || (manifest.mediaType && manifest.mediaType !== MANIFEST) || !manifest.config || !Array.isArray(manifest.layers)) fail('invalid OCI image manifest');
  if (manifest.config.mediaType !== 'application/vnd.oci.image.config.v1+json') fail('invalid OCI config mediaType');
  const config = await streamJsonBlob(handle, entries, manifest.config, 'image config', fileSize);
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('image config must be a JSON object');
  if (typeof config.os !== 'string' || !config.os || typeof config.architecture !== 'string' || !config.architecture) fail('image config must declare OS and architecture');
  if (!config.rootfs || config.rootfs.type !== 'layers' || !Array.isArray(config.rootfs.diff_ids) || config.rootfs.diff_ids.length !== manifest.layers.length || config.rootfs.diff_ids.some((id) => typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id))) fail('image config rootfs diff_ids do not match its layers');
  if (descriptor.platform !== undefined) {
    const platform = descriptor.platform;
    if (!platform || typeof platform !== 'object' || typeof platform.os !== 'string' || typeof platform.architecture !== 'string') fail('invalid image platform descriptor');
    if (platform.os !== config.os || platform.architecture !== config.architecture || (platform.variant !== undefined && platform.variant !== config.variant)) fail('image config platform does not match index descriptor');
  }
  for (const layer of manifest.layers) {
    if (!layer || !['application/vnd.oci.image.layer.v1.tar', 'application/vnd.oci.image.layer.v1.tar+gzip', 'application/vnd.oci.image.layer.v1.tar+zstd', 'application/vnd.oci.image.layer.nondistributable.v1.tar', 'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip', 'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd'].includes(layer.mediaType)) fail('invalid OCI layer mediaType');
    await streamBlob(handle, entries, layer, 'image layer', fileSize);
  }
  if (manifest.subject) await streamBlob(handle, entries, manifest.subject, 'image subject', fileSize);
}

async function streamNestedIndex(handle, entries, descriptor, seen, fileSize) {
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const index = await streamJsonBlob(handle, entries, descriptor, 'nested image index', fileSize);
  if (index.schemaVersion !== 2 || !Array.isArray(index.manifests)) fail('invalid nested OCI index');
  for (const item of index.manifests) {
    streamDescriptor(item, 'nested index');
    if (item.mediaType === INDEX) await streamNestedIndex(handle, entries, item, seen, fileSize);
    else if (item.mediaType === MANIFEST) await streamImageManifest(handle, entries, item, seen, fileSize);
    else fail('unsupported OCI index mediaType: ' + item.mediaType);
  }
}

/** Verify an OCI archive from disk without loading layer payloads into memory. */
export async function inspectOciArchiveFile(filePath) {
  const handle = await openFile(filePath, 'r');
  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (!stat.isFile() || fileSize < STREAM_BLOCK * 3) fail('archive is empty or too small');
    const entries = await indexTarFile(handle, fileSize);
    const layoutEntry = entries.get('oci-layout'), indexEntry = entries.get('index.json');
    if (!layoutEntry || !indexEntry) fail('oci-layout or index.json missing');
    let layout, index;
    try {
      layout = JSON.parse((await readSmallRange(handle, layoutEntry.offset, layoutEntry.size, fileSize, 'oci-layout')).toString('utf8'));
      index = JSON.parse((await readSmallRange(handle, indexEntry.offset, indexEntry.size, fileSize, 'index.json')).toString('utf8'));
    } catch (error) {
      if (String(error.message).startsWith('Invalid OCI archive:')) throw error;
      fail('layout or index JSON is malformed');
    }
    if (!layout || layout.imageLayoutVersion !== '1.0.0') fail('unsupported OCI layout version');
    if (!index || index.schemaVersion !== 2 || !Array.isArray(index.manifests) || index.manifests.length === 0) fail('index.json must contain manifests');
    const seen = new Set();
    for (const item of index.manifests) {
      streamDescriptor(item, 'top-level index');
      if (item.mediaType === INDEX) await streamNestedIndex(handle, entries, item, seen, fileSize);
      else if (item.mediaType === MANIFEST) await streamImageManifest(handle, entries, item, seen, fileSize);
      else fail('unsupported top-level OCI mediaType: ' + item.mediaType);
    }
    return {
      format: 'oci-image-layout',
      layout_version: '1.0.0',
      manifest_count: seen.size,
      file_count: entries.size,
      archive_size: fileSize,
      archive_sha256: await hashWholeFile(handle, fileSize)
    };
  } finally {
    await handle.close();
  }
}
