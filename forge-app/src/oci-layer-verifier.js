import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { Transform } from 'node:stream';
import { applyOciLayerTarStream, resolveOciRootfsPath } from './oci-rootfs.js';
import { inspectOciArchiveFile } from './oci-archive.js';

const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const JSON_LIMIT = 16 * 1024 * 1024;
function fail(message) { throw new Error('Invalid OCI layer: ' + message); }
function textField(bytes) {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8');
}
function tarNumber(bytes, label) {
  const value = textField(bytes).trim();
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) fail('invalid tar ' + label);
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) fail('tar ' + label + ' is too large');
  return number;
}
function parsePax(bytes) {
  const values = {};
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) fail('malformed PAX metadata');
    const lengthText = bytes.subarray(offset, space).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(lengthText)) fail('invalid PAX record length');
    const length = Number(lengthText), end = offset + length;
    if (!Number.isSafeInteger(length) || end > bytes.length || bytes[end - 1] !== 10) fail('truncated PAX record');
    const record = bytes.subarray(space + 1, end - 1).toString('utf8');
    const equal = record.indexOf('=');
    if (equal < 1) fail('invalid PAX key/value');
    values[record.slice(0, equal)] = record.slice(equal + 1);
    offset = end;
  }
  return values;
}
function safeBlobPath(value) {
  if (!value || value.startsWith('/') || value.includes('\\')) fail('unsafe OCI archive path');
  const parts = value.replace(/\/+$/, '').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('unsafe OCI archive path');
  return parts.join('/');
}

// Indexes the outer OCI TAR without reading blob payloads into memory.
async function indexOuterTar(handle, size) {
  const entries = new Map();
  let offset = 0, zeros = 0, pax = {}, globalPax = {}, longName = null;
  while (offset + BLOCK <= size) {
    const header = Buffer.alloc(BLOCK);
    const { bytesRead } = await handle.read(header, 0, BLOCK, offset);
    if (bytesRead !== BLOCK) fail('truncated outer TAR header');
    offset += BLOCK;
    if (header.equals(ZERO)) { if (++zeros === 2) break; continue; }
    if (zeros) fail('data after outer TAR end marker');
    const expected = tarNumber(header.subarray(148, 156), 'checksum');
    let checksum = 0;
    for (let i = 0; i < BLOCK; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== expected) fail('outer TAR checksum mismatch');
    const name = textField(header.subarray(0, 100));
    const prefix = textField(header.subarray(345, 500));
    const headerName = prefix ? prefix + '/' + name : name;
    const entrySize = tarNumber(header.subarray(124, 136), 'entry size');
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataOffset = offset, padded = Math.ceil(entrySize / BLOCK) * BLOCK;
    if (!Number.isSafeInteger(padded) || offset + padded > size) fail('truncated outer TAR entry');
    if (['x', 'g', 'L'].includes(type)) {
      if (entrySize > 1024 * 1024) fail('outer TAR metadata too large');
      const data = Buffer.alloc(entrySize);
      if (entrySize) await handle.read(data, 0, entrySize, dataOffset);
      if (type === 'x') pax = parsePax(data);
      else if (type === 'g') globalPax = { ...globalPax, ...parsePax(data) };
      else longName = data.toString('utf8').replace(/\0.*$/s, '').replace(/\n$/, '');
    } else {
      const metadata = { ...globalPax, ...pax }; pax = {};
      const path = safeBlobPath(metadata.path || longName || headerName); longName = null;
      if (metadata.size !== undefined && Number(metadata.size) !== entrySize) fail('outer TAR PAX size mismatch');
      if (type === '0' || type === '7') {
        if (entries.has(path)) fail('duplicate outer TAR path');
        entries.set(path, { offset: dataOffset, size: entrySize });
      } else if (type !== '5') fail('unsupported outer TAR entry type');
    }
    offset += padded;
  }
  if (zeros < 2) fail('outer TAR end marker missing');
  return entries;
}
async function readJson(handle, entries, digest) {
  const entry = entries.get('blobs/sha256/' + digest.slice(7));
  if (!entry || entry.size > JSON_LIMIT) fail('missing or oversized OCI JSON blob');
  const bytes = Buffer.alloc(entry.size);
  if (entry.size) await handle.read(bytes, 0, entry.size, entry.offset);
  try { return JSON.parse(bytes.toString('utf8')); } catch { fail('malformed OCI JSON blob'); }
}
async function verifyLayer(filePath, handle, entries, layer, expectedDiffId, rootfs = null, rootfsOptions = {}) {
  const path = 'blobs/sha256/' + layer.digest.slice(7);
  const entry = entries.get(path);
  if (!entry || entry.size !== layer.size) fail('layer blob missing or size mismatch: ' + path);
  const media = layer.mediaType;
  if (media.endsWith('+zstd')) fail('zstd layer DiffID verification is not supported yet');
  const source = createReadStream(filePath, { start: entry.offset, end: entry.offset + entry.size - 1 });
  const stream = media.endsWith('+gzip') ? source.pipe(createGunzip()) : source;
  const hash = createHash('sha256');
  let uncompressedSize = 0;
  let actual;
  if (rootfs) {
    const hashing = new Transform({
      transform(chunk, encoding, callback) {
        hash.update(chunk);
        uncompressedSize += chunk.length;
        callback(null, chunk);
      }
    });
    await applyOciLayerTarStream(stream.pipe(hashing), rootfs, rootfsOptions);
    actual = 'sha256:' + hash.digest('hex');
  } else {
    for await (const chunk of stream) {
      hash.update(chunk);
      uncompressedSize += chunk.length;
    }
    actual = 'sha256:' + hash.digest('hex');
  }
  if (actual !== expectedDiffId) fail('uncompressed layer DiffID mismatch: expected ' + expectedDiffId + ', got ' + actual);
  return { diff_id: actual, compressed_size: entry.size, uncompressed_size: uncompressedSize, compression: media.endsWith('+gzip') ? 'gzip' : 'none' };
}
async function inspectManifest(filePath, handle, entries, descriptor, seen, results) {
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const manifest = await readJson(handle, entries, descriptor.digest);
  if (!manifest || manifest.schemaVersion !== 2 || !manifest.config || !Array.isArray(manifest.layers)) fail('invalid image manifest');
  const config = await readJson(handle, entries, manifest.config.digest);
  if (!config.rootfs || config.rootfs.type !== 'layers' || !Array.isArray(config.rootfs.diff_ids) || config.rootfs.diff_ids.length !== manifest.layers.length) fail('config DiffID count does not match image layers');
  const layers = [];
  for (let i = 0; i < manifest.layers.length; i++) {
    layers.push(await verifyLayer(filePath, handle, entries, manifest.layers[i], config.rootfs.diff_ids[i]));
  }
  results.push({ os: config.os, architecture: config.architecture, layers });
}
async function inspectIndex(filePath, handle, entries, descriptor, seen, results) {
  if (descriptor.mediaType === 'application/vnd.oci.image.manifest.v1+json') {
    await inspectManifest(filePath, handle, entries, descriptor, seen, results);
    return;
  }
  if (descriptor.mediaType !== 'application/vnd.oci.image.index.v1+json') fail('unsupported index descriptor mediaType');
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const index = await readJson(handle, entries, descriptor.digest);
  for (const child of index.manifests || []) await inspectIndex(filePath, handle, entries, child, seen, results);
}

/**
 * Recompute every image layer's uncompressed DiffID from its actual bytes.
 * Layer payloads are streamed; only bounded OCI JSON documents are buffered.
 * zstd deep inspection is deliberately rejected until a supported decoder is added.
 */
export async function inspectOciLayerDiffIdsFile(filePath) {
  await inspectOciArchiveFile(filePath);
  const handle = await open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const entries = await indexOuterTar(handle, stat.size);
    const indexEntry = entries.get('index.json');
    if (!indexEntry || indexEntry.size > JSON_LIMIT) fail('missing or oversized index.json');
    const indexBytes = Buffer.alloc(indexEntry.size);
    if (indexEntry.size) await handle.read(indexBytes, 0, indexEntry.size, indexEntry.offset);
    let index;
    try { index = JSON.parse(indexBytes.toString('utf8')); } catch { fail('malformed index.json'); }
    const results = [], seen = new Set();
    for (const descriptor of index.manifests || []) await inspectIndex(filePath, handle, entries, descriptor, seen, results);
    if (!results.length) fail('no image manifests found');
    return { image_count: results.length, images: results, verified_layer_count: results.reduce((sum, image) => sum + image.layers.length, 0) };
  } finally {
    await handle.close();
  }
}

async function inspectManifestRootfs(filePath, handle, entries, descriptor, seen, results, rootfsOptions = {}) {
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const manifest = await readJson(handle, entries, descriptor.digest);
  if (!manifest || manifest.schemaVersion !== 2 || !manifest.config || !Array.isArray(manifest.layers)) fail('invalid image manifest');
  const config = await readJson(handle, entries, manifest.config.digest);
  if (!config.rootfs || config.rootfs.type !== 'layers' || !Array.isArray(config.rootfs.diff_ids) || config.rootfs.diff_ids.length !== manifest.layers.length) fail('config DiffID count does not match image layers');
  const rootfs = new Map(), layers = [];
  for (let i = 0; i < manifest.layers.length; i++) {
    layers.push(await verifyLayer(filePath, handle, entries, manifest.layers[i], config.rootfs.diff_ids[i], rootfs, rootfsOptions));
  }
  results.push({ os: config.os, architecture: config.architecture, layers, rootfs });
}
async function inspectIndexRootfs(filePath, handle, entries, descriptor, seen, results, rootfsOptions = {}) {
  if (descriptor.mediaType === 'application/vnd.oci.image.manifest.v1+json') {
    await inspectManifestRootfs(filePath, handle, entries, descriptor, seen, results, rootfsOptions);
    return;
  }
  if (descriptor.mediaType !== 'application/vnd.oci.image.index.v1+json') fail('unsupported index descriptor mediaType');
  if (seen.has(descriptor.digest)) return;
  seen.add(descriptor.digest);
  const index = await readJson(handle, entries, descriptor.digest);
  for (const child of index.manifests || []) await inspectIndexRootfs(filePath, handle, entries, child, seen, results, rootfsOptions);
}
function inspectRequirements(rootfs, { requiredPaths = [], requiredHeaders = [], requiredSonames = [] }) {
  const resolveFile = (path) => {
    try { return resolveOciRootfsPath(rootfs, path); }
    catch { return null; }
  };
  const paths = requiredPaths.map((path) => {
    const resolved = resolveFile(path);
    return { path, present: Boolean(resolved), resolved_path: resolved?.path ?? null };
  });
  const headers = requiredHeaders.map((header) => {
    const matches = [...rootfs.keys()].filter((path) => path === header || path.endsWith('/' + header));
    const resolved = matches.flatMap((path) => {
      const file = resolveFile(path);
      return file ? [{ path, resolved_path: file.path }] : [];
    });
    return { header, present: resolved.length > 0, paths: matches, resolved };
  });
  const sonames = requiredSonames.map((soname) => {
    const matches = [...rootfs.keys()].filter((path) => path.split('/').at(-1) === soname);
    const resolved = matches.flatMap((path) => {
      const file = resolveFile(path);
      return file ? [{ path, resolved_path: file.path }] : [];
    });
    return { soname, present: resolved.length > 0, matches, resolved };
  });
  return { paths, headers, sonames, valid: [...paths, ...headers, ...sonames].every((item) => item.present) };
}

/** Verify DiffIDs and build the merged rootfs index from the actual layer TAR streams. */
export async function inspectOciRootfsFile(filePath, requirements = {}, options = {}) {
  await inspectOciArchiveFile(filePath);
  const handle = await open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const entries = await indexOuterTar(handle, stat.size);
    const indexEntry = entries.get('index.json');
    if (!indexEntry || indexEntry.size > JSON_LIMIT) fail('missing or oversized index.json');
    const indexBytes = Buffer.alloc(indexEntry.size);
    if (indexEntry.size) await handle.read(indexBytes, 0, indexEntry.size, indexEntry.offset);
    let index;
    try { index = JSON.parse(indexBytes.toString('utf8')); } catch { fail('malformed index.json'); }
    const results = [], seen = new Set();
    const rootfsOptions = { captureFiles: options.captureFiles || {} };
    for (const descriptor of index.manifests || []) await inspectIndexRootfs(filePath, handle, entries, descriptor, seen, results, rootfsOptions);
    if (!results.length) fail('no image manifests found');
    return {
      image_count: results.length,
      images: results.map(({ rootfs, ...image }) => ({
        ...image,
        rootfs_entry_count: rootfs.size,
        requirements: inspectRequirements(rootfs, requirements),
        captured_files: Object.fromEntries(Object.keys(rootfsOptions.captureFiles).flatMap((path) => {
          try {
            const resolved = resolveOciRootfsPath(rootfs, path);
            return resolved.entry.content ? [[path, resolved.entry.content.toString('utf8')]] : [];
          } catch { return []; }
        }))
      })),
      verified_layer_count: results.reduce((sum, image) => sum + image.layers.length, 0)
    };
  } finally {
    await handle.close();
  }
}
