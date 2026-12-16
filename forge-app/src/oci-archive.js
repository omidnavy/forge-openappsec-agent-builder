import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const INDEX = 'application/vnd.oci.image.index.v1+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
function fail(message) { throw new Error('Invalid OCI archive: ' + message); }
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decodeUtf8(bytes, label) { try { return UTF8.decode(bytes); } catch { fail('invalid UTF-8 ' + label); } }
function field(b) { const i = b.indexOf(0); return decodeUtf8(b.subarray(0, i < 0 ? b.length : i), 'TAR field'); }
function octal(b, label) {
  const value = field(b).trim().replace(/\0/g, '');
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) fail('invalid tar ' + label);
  const n = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(n)) fail('tar ' + label + ' too large');
  return n;
}

function tarNumber(b, label) {
  if (b[0] & 0x80) {
    if (b[0] & 0x40) fail('negative tar ' + label);
    let value = BigInt(b[0] & 0x7f);
    for (let i = 1; i < b.length; i++) value = (value << 8n) | BigInt(b[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('tar ' + label + ' too large');
    return Number(value);
  }
  return octal(b, label);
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
    const record = decodeUtf8(b.subarray(space + 1, end - 1), 'PAX metadata'), eq = record.indexOf('=');
    if (eq < 1) fail('invalid PAX key/value');
    result[record.slice(0, eq)] = record.slice(eq + 1);
    offset = end;
  }
  return result;
}
function safePath(value, allowRoot = false) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') || value.startsWith('/')) fail('unsafe tar path');
  let normalized = value;
  // Common TAR producers prefix every member with "./". Strip only leading
  // dot-directory prefixes; embedded dot components and parent traversal stay forbidden.
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized) {
    if (allowRoot) return '';
    fail('unsafe tar path: ' + value);
  }
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('unsafe tar path: ' + value);
  return parts.join('/');
}
function registerTarPath(index, path, isDirectory) {
  if (index.explicit.has(path)) fail('duplicate tar path: ' + path);
  if (index.explicit.size >= 1000000) fail('tar contains too many entries');
  let parent = path;
  while (parent.includes('/')) {
    parent = parent.slice(0, parent.lastIndexOf('/'));
    if (index.files.has(parent)) fail('tar path has a non-directory parent: ' + parent);
    index.directories.add(parent);
  }
  if (!isDirectory && index.directories.has(path)) fail('tar file path conflicts with a directory: ' + path);
  index.explicit.add(path);
  if (isDirectory) index.directories.add(path);
  else index.files.add(path);
}
function readTar(archive) {
  const files = new Map();
  const pathIndex = { explicit: new Set(), files: new Set(), directories: new Set() };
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
    const headerSize = tarNumber(h.subarray(124, 136), 'entry size');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      const paddedMetadata = Math.ceil(headerSize / BLOCK) * BLOCK;
      if (offset + paddedMetadata > archive.length) fail('truncated tar metadata');
      const metadata = archive.subarray(offset, offset + headerSize); offset += paddedMetadata;
      if (type === 'x') pax = { ...pax, ...paxRecords(metadata) };
      else if (type === 'g') {
        for (const [key, value] of Object.entries(paxRecords(metadata))) { if (value === '') delete globalPax[key]; else globalPax[key] = value; }
      } else if (type === 'L') longName = decodeUtf8(metadata, 'GNU long name').replace(/\0.*$/s, '').replace(/\n$/, '');
      else decodeUtf8(metadata, 'GNU long link');
      continue;
    }
    const meta = { ...globalPax, ...pax };
    pax = {};
    if (meta.hdrcharset !== undefined && meta.hdrcharset !== 'ISO-IR 10646 2000 UTF-8') fail('unsupported PAX hdrcharset: ' + meta.hdrcharset);
    let size = headerSize;
    if (meta.size !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/.test(meta.size)) fail('invalid PAX size');
      size = Number(meta.size);
      if (!Number.isSafeInteger(size)) fail('PAX size exceeds safe integer range');
    }
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (!Number.isSafeInteger(padded) || offset + padded > archive.length) fail('truncated tar entry');
    const data = archive.subarray(offset, offset + size); offset += padded;
    const pathValue = Object.hasOwn(meta, 'path') ? meta.path : longName !== null ? longName : headerName;
    const path = safePath(pathValue, type === '5'); longName = null;
    if (type === '5') {
      if (size) fail('directory entry has data');
      registerTarPath(pathIndex, path, true);
      continue;
    }
    if (type !== '0' && type !== '7') fail('links and special tar entries are forbidden');
    registerTarPath(pathIndex, path, false);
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
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open as openFile, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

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
  const pathIndex = { explicit: new Set(), files: new Set(), directories: new Set() };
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
    const headerSize = tarNumber(header.subarray(124, 136), 'entry size');
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataOffset = offset;
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      const paddedMetadata = Math.ceil(headerSize / STREAM_BLOCK) * STREAM_BLOCK;
      if (headerSize > 1024 * 1024) fail('tar metadata entry exceeds size limit');
      if (!Number.isSafeInteger(paddedMetadata) || offset + paddedMetadata > fileSize) fail('truncated tar metadata');
      const data = await readAt(handle, dataOffset, headerSize, fileSize);
      if (type === 'x') pax = { ...pax, ...paxRecords(data) };
      else if (type === 'g') {
        for (const [key, value] of Object.entries(paxRecords(data))) { if (value === '') delete globalPax[key]; else globalPax[key] = value; }
      } else if (type === 'L') longName = decodeUtf8(data, 'GNU long name').replace(/\0.*$/s, '').replace(/\n$/, '');
      else decodeUtf8(data, 'GNU long link');
      offset += paddedMetadata;
      continue;
    }
    const meta = { ...globalPax, ...pax };
    pax = {};
    if (meta.hdrcharset !== undefined && meta.hdrcharset !== 'ISO-IR 10646 2000 UTF-8') fail('unsupported PAX hdrcharset: ' + meta.hdrcharset);
    let size = headerSize;
    if (meta.size !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/.test(meta.size)) fail('invalid PAX size');
      size = Number(meta.size);
      if (!Number.isSafeInteger(size)) fail('PAX size exceeds safe integer range');
    }
    const padded = Math.ceil(size / STREAM_BLOCK) * STREAM_BLOCK;
    if (!Number.isSafeInteger(padded) || offset + padded > fileSize) fail('truncated tar entry');
    const pathValue = Object.hasOwn(meta, 'path') ? meta.path : longName !== null ? longName : headerName;
    const path = safePath(pathValue, type === '5');
    longName = null;
    if (type === '5') {
      if (size) fail('directory entry has data');
      registerTarPath(pathIndex, path, true);
      offset += padded;
      continue;
    }
    if (type !== '0' && type !== '7') fail('links and special tar entries are forbidden');
    registerTarPath(pathIndex, path, false);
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


async function collectImageManifestDigests(handle, entries, descriptor, seenIndexes, manifests, fileSize) {
  if (descriptor.mediaType === MANIFEST) {
    manifests.add(descriptor.digest);
    return;
  }
  if (descriptor.mediaType !== INDEX) fail('unsupported OCI index mediaType during layout materialization');
  if (seenIndexes.has(descriptor.digest)) return;
  seenIndexes.add(descriptor.digest);
  const index = await streamJsonBlob(handle, entries, descriptor, 'nested image index', fileSize);
  for (const child of index.manifests || []) await collectImageManifestDigests(handle, entries, child, seenIndexes, manifests, fileSize);
}

/**
 * Materialize a previously verified OCI archive as a local OCI image layout.
 * The outer TAR is indexed first and only regular files are copied; links,
 * traversal paths and special entries have already been rejected by the
 * archive verifier. Blob payloads are copied as streams.
 */
export async function materializeOciLayoutArchive(filePath, outputDirectory) {
  const inspection = await inspectOciArchiveFile(filePath);
  const handle = await openFile(filePath, 'r');
  const output = resolve(outputDirectory);
  let outputCreated = false;
  try {
    const stat = await handle.stat();
    const entries = await indexTarFile(handle, stat.size);
    const indexEntry = entries.get('index.json');
    if (!indexEntry || indexEntry.size > STREAM_JSON_LIMIT) fail('missing or oversized index.json');
    const index = JSON.parse((await readSmallRange(handle, indexEntry.offset, indexEntry.size, stat.size, 'index.json')).toString('utf8'));
    const manifests = new Set(), seenIndexes = new Set();
    for (const descriptor of index.manifests) {
      await collectImageManifestDigests(handle, entries, descriptor, seenIndexes, manifests, stat.size);
    }
    if (manifests.size !== 1) fail('dependency handoff requires an OCI layout containing exactly one image manifest');
    await mkdir(output);
    outputCreated = true;
    const inventory = [];
    for (const [path, entry] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const destination = join(output, ...path.split('/'));
      const parent = dirname(destination);
      await mkdir(parent, { recursive: true });
      const parentInfo = await lstat(parent);
      if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) fail('unsafe OCI layout extraction parent');
      if (entry.size === 0) {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(destination, Buffer.alloc(0), { flag: 'wx', mode: 0o644 });
      } else {
        await pipeline(
          handle.createReadStream({ start: entry.offset, end: entry.offset + entry.size - 1, autoClose: false }),
          createWriteStream(destination, { flags: 'wx', mode: 0o644 })
        );
      }
      inventory.push({ path, size: entry.size, sha256: await hashRange(handle, entry.offset, entry.size, stat.size) });
    }
    const layoutDigest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
    return {
      layout_directory: output,
      manifest_digest: [...manifests][0],
      layout_digest: layoutDigest,
      file_count: inventory.length,
      archive_sha256: inspection.archive_sha256
    };
  } catch (error) {
    if (outputCreated) {
      const { rm } = await import('node:fs/promises');
      await rm(output, { recursive: true, force: true });
    }
    throw error;
  } finally {
    await handle.close();
  }
}

/** Re-hash a materialized OCI layout before exposing it as a BuildKit context. */
export async function verifyOciLayoutDirectory(layoutDirectory, { manifestDigest, layoutDigest }) {
  const root = resolve(layoutDirectory);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) fail('OCI layout root must be a real directory');
  const inventory = [];
  async function visit(directory) {
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const fullPath = join(directory, child.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) fail('symlinks are forbidden in materialized OCI layouts');
      if (info.isDirectory()) {
        await visit(fullPath);
      } else if (info.isFile()) {
        const path = relative(root, fullPath).split(sep).join('/');
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of createReadStream(fullPath)) {
          hash.update(chunk);
          size += chunk.length;
        }
        inventory.push({ path, size, sha256: hash.digest('hex') });
      } else {
        fail('special filesystem entry in materialized OCI layout');
      }
    }
  }
  await visit(root);
  inventory.sort((a, b) => a.path.localeCompare(b.path));
  const actualLayoutDigest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  if (actualLayoutDigest !== layoutDigest) fail('materialized OCI layout digest mismatch');
  const byPath = new Map(inventory.map((entry) => [entry.path, entry]));
  const layoutEntry = byPath.get('oci-layout');
  const indexEntry = byPath.get('index.json');
  if (!layoutEntry || !indexEntry || layoutEntry.size > STREAM_JSON_LIMIT || indexEntry.size > STREAM_JSON_LIMIT) fail('materialized OCI layout metadata missing or oversized');
  const layout = JSON.parse(await readFile(join(root, 'oci-layout'), 'utf8'));
  const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
  if (layout.imageLayoutVersion !== '1.0.0' || index.schemaVersion !== 2 || !Array.isArray(index.manifests)) fail('invalid materialized OCI layout metadata');
  if (!/^sha256:[a-f0-9]{64}$/.test(manifestDigest || '')) fail('invalid expected OCI manifest digest');
  const seen = new Set(), manifests = new Set();
  async function collect(descriptor) {
    if (descriptor.mediaType === MANIFEST) {
      manifests.add(descriptor.digest);
      return;
    }
    if (descriptor.mediaType !== INDEX || seen.has(descriptor.digest)) return;
    seen.add(descriptor.digest);
    const blobPath = 'blobs/sha256/' + descriptor.digest.slice(7);
    const blobEntry = byPath.get(blobPath);
    if (!blobEntry || blobEntry.size > STREAM_JSON_LIMIT || blobEntry.sha256 !== descriptor.digest.slice(7)) fail('invalid nested OCI index blob');
    const nested = JSON.parse(await readFile(join(root, ...blobPath.split('/')), 'utf8'));
    for (const child of nested.manifests || []) await collect(child);
  }
  for (const descriptor of index.manifests) await collect(descriptor);
  if (!manifests.has(manifestDigest)) fail('expected OCI manifest is not referenced by the layout index');
  const manifestPath = 'blobs/sha256/' + manifestDigest.slice(7);
  const manifestEntry = byPath.get(manifestPath);
  if (!manifestEntry || manifestEntry.sha256 !== manifestDigest.slice(7)) fail('OCI manifest blob digest mismatch');
  return { layout_directory: root, manifest_digest: manifestDigest, layout_digest: actualLayoutDigest, file_count: inventory.length };
}
