import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';

const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const MAX_METADATA = 1024 * 1024;
const PAX_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function fail(message) { throw new Error('Invalid OCI rootfs layer: ' + message); }
function decodeUtf8(bytes, label) {
  try { return PAX_UTF8_DECODER.decode(bytes); }
  catch { fail('invalid UTF-8 ' + label); }
}
function textField(bytes, label) {
  const end = bytes.indexOf(0);
  return decodeUtf8(bytes.subarray(0, end < 0 ? bytes.length : end), label);
}
function field(bytes) {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8');
}
function number(bytes, label, { allowBase256 = false } = {}) {
  if (allowBase256 && (bytes[0] & 0x80)) {
    if (bytes[0] & 0x40) fail('negative TAR ' + label);
    let value = BigInt(bytes[0] & 0x7f);
    for (let i = 1; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('TAR ' + label + ' exceeds safe integer range');
    return Number(value);
  }
  const raw = field(bytes).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) fail('invalid TAR ' + label);
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value)) fail('TAR ' + label + ' exceeds safe integer range');
  return value;
}
function normalizeArchivePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.startsWith('/') || value.includes('\\')) fail('unsafe path');
  // TAR producers commonly prefix every entry with "./". Strip only harmless
  // leading prefixes; embedded dot components and all parent traversal remain invalid.
  let normalized = value;
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized) return '';
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('unsafe path: ' + value);
  return parts.join('/');
}
function parsePax(bytes) {
  const result = {};
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) fail('malformed PAX metadata');
    const raw = bytes.subarray(offset, space).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(raw)) fail('invalid PAX record length');
    const length = Number(raw), end = offset + length;
    if (!Number.isSafeInteger(length) || end > bytes.length || bytes[end - 1] !== 10) fail('truncated PAX record');
    let record;
    try {
      record = PAX_UTF8_DECODER.decode(bytes.subarray(space + 1, end - 1));
    } catch {
      fail('invalid UTF-8 PAX metadata');
    }
    const equal = record.indexOf('=');
    if (equal < 1) fail('invalid PAX key/value');
    result[record.slice(0, equal)] = record.slice(equal + 1);
    offset = end;
  }
  return result;
}
class StreamReader {
  constructor(stream) { this.iterator = stream[Symbol.asyncIterator](); this.buffer = Buffer.alloc(0); this.done = false; }
  async fill(size) {
    while (this.buffer.length < size && !this.done) {
      const next = await this.iterator.next();
      if (next.done) this.done = true;
      else this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : next.value;
    }
  }
  async read(size) {
    await this.fill(size);
    if (this.buffer.length < size) fail('truncated TAR stream');
    const value = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return value;
  }
  async skip(size) {
    let remaining = size;
    while (remaining > 0) {
      if (!this.buffer.length) await this.fill(1);
      if (!this.buffer.length) fail('truncated TAR payload');
      const count = Math.min(remaining, this.buffer.length);
      this.buffer = this.buffer.subarray(count);
      remaining -= count;
    }
  }
  async end() { await this.fill(1); return this.done && this.buffer.length === 0; }
}
function resolveSymlink(path, target) {
  if (typeof target !== 'string' || !target || target.includes('\0') || target.includes('\\')) fail('unsafe symlink target for ' + path);
  const stack = target.startsWith('/') ? [] : path.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) fail('symlink escapes rootfs: ' + path);
      stack.pop();
    } else stack.push(part);
  }
  return stack.join('/');
}
function removeTree(rootfs, target) {
  for (const key of rootfs.keys()) if (key === target || key.startsWith(target + '/')) rootfs.delete(key);
}
function applyWhiteouts(rootfs, whiteouts, opaqueDirs) {
  for (const dir of opaqueDirs) {
    const prefix = dir ? dir + '/' : '';
    for (const key of rootfs.keys()) if (key.startsWith(prefix) && key !== dir) rootfs.delete(key);
  }
  for (const target of whiteouts) removeTree(rootfs, target);
}
function registerLayerPath(index, path, isDirectory) {
  if (index.explicit.has(path)) fail('duplicate path within layer: ' + path);
  let parent = path;
  while (parent.includes('/')) {
    parent = parent.slice(0, parent.lastIndexOf('/'));
    if (index.files.has(parent)) fail('layer path has a non-directory parent: ' + parent);
    index.directories.add(parent);
  }
  if (isDirectory) {
    if (index.files.has(path)) fail('layer path conflicts with a non-directory: ' + path);
    index.directories.add(path);
  } else {
    if (index.directories.has(path)) fail('layer path conflicts with a directory: ' + path);
    index.files.add(path);
  }
  index.explicit.add(path);
}
function applyAdditions(rootfs, additions) {
  for (const [path, entry] of additions) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const current = rootfs.get(parent);
      if (current && current.type !== 'directory') removeTree(rootfs, parent);
      rootfs.set(parent, { type: 'directory', size: 0 });
    }
    if (entry.type === 'directory') {
      const current = rootfs.get(path);
      if (current && current.type !== 'directory') removeTree(rootfs, path);
    } else {
      removeTree(rootfs, path);
    }
    rootfs.set(path, entry);
  }
}

/**
 * Parse one uncompressed OCI layer TAR from a stream and apply its overlay
 * entries to a rootfs index. File bytes are skipped, never retained.
 * Map values are { type: 'file'|'symlink'|'hardlink', size, link? }.
 */
export async function applyOciLayerTarStream(stream, rootfs = new Map(), { captureFiles = {} } = {}) {
  const reader = new StreamReader(stream);
  const additions = new Map(), whiteouts = [], opaqueDirs = [];
  const pathIndex = { explicit: new Set(), files: new Set(), directories: new Set() };
  const captureLimits = new Map(Object.entries(captureFiles).map(([path, limit]) => [
    normalizeArchivePath(path.startsWith('/') ? path.slice(1) : path), limit
  ]));
  for (const [path, limit] of captureLimits) if (!Number.isSafeInteger(limit) || limit < 0) fail('invalid capture size limit for ' + path);
  let zeroBlocks = 0, pax = {}, globalPax = {}, longName = null, longLink = null;
  let entryCount = 0;
  while (true) {
    const header = await reader.read(BLOCK);
    if (header.equals(ZERO)) {
      zeroBlocks++;
      if (zeroBlocks === 2) break;
      continue;
    }
    if (zeroBlocks) fail('non-zero data between TAR end blocks');
    const expected = number(header.subarray(148, 156), 'checksum');
    let checksum = 0;
    for (let i = 0; i < BLOCK; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== expected) fail('TAR header checksum mismatch');
    const name = textField(header.subarray(0, 100), 'TAR entry name');
    const prefix = textField(header.subarray(345, 500), 'TAR prefix');
    const headerPath = prefix ? prefix + '/' + name : name;
    if (++entryCount > 1000000) fail('layer contains too many TAR entries');
    const headerSize = number(header.subarray(124, 136), 'entry size', { allowBase256: true });
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const linkHeader = textField(header.subarray(157, 257), 'TAR link target');
    if (['x', 'g', 'L', 'K'].includes(type)) {
      if (headerSize > MAX_METADATA) fail('TAR metadata exceeds limit');
      const data = await reader.read(headerSize);
      await reader.skip((BLOCK - headerSize % BLOCK) % BLOCK);
      if (type === 'x') pax = { ...pax, ...parsePax(data) };
      else if (type === 'g') {
        // POSIX global PAX records with empty values delete prior global keywords.
        for (const [key, value] of Object.entries(parsePax(data))) {
          if (value === '') delete globalPax[key];
          else globalPax[key] = value;
        }
      } else if (type === 'L') longName = textField(data, 'GNU long name').replace(/\n$/, '');
      else longLink = textField(data, 'GNU long link').replace(/\n$/, '');
      continue;
    }
    const meta = { ...globalPax, ...pax };
    pax = {};
    if (meta.hdrcharset !== undefined && meta.hdrcharset !== 'ISO-IR 10646 2000 UTF-8') {
      fail('unsupported PAX hdrcharset: ' + meta.hdrcharset);
    }
    const pathValue = Object.hasOwn(meta, 'path')
      ? meta.path
      : longName !== null ? longName : headerPath;
    const path = normalizeArchivePath(pathValue);
    const link = Object.hasOwn(meta, 'linkpath')
      ? meta.linkpath
      : longLink !== null ? longLink : linkHeader;
    longName = null; longLink = null;
    let size = headerSize;
    if (meta.size !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/.test(meta.size)) fail('invalid PAX size');
      size = Number(meta.size);
      if (!Number.isSafeInteger(size)) fail('PAX size exceeds safe integer range');
    }
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (!Number.isSafeInteger(padded)) fail('TAR entry size overflow');
    if (type === '5') {
      if (size) fail('directory entry contains data');
      // "./" denotes the root directory itself; it is already implicit.
      if (path) {
        registerLayerPath(pathIndex, path, true);
        additions.set(path, { type: 'directory', size: 0 });
      }
      await reader.skip(padded);
      continue;
    }
    if (!path) fail('root path may only be represented by a directory entry');
    if (type === '0' || type === '7') {
      const base = path.split('/').at(-1), dir = path.split('/').slice(0, -1).join('/');
      if (base.startsWith('.wh.')) {
        if (size !== 0) fail('whiteout entry contains data');
        if (base === '.wh..wh..opq') opaqueDirs.push(dir);
        else {
          const hidden = base.slice(4);
          if (!hidden) fail('empty whiteout target');
          whiteouts.push((dir ? dir + '/' : '') + hidden);
        }
        await reader.skip(padded);
        continue;
      }
      registerLayerPath(pathIndex, path, false);
      if (captureLimits.has(path)) {
        const limit = captureLimits.get(path);
        if (size > limit) fail('captured file exceeds configured limit: ' + path);
        const content = await reader.read(size);
        additions.set(path, { type: 'file', size, content: Buffer.from(content) });
        await reader.skip(padded - size);
      } else {
        additions.set(path, { type: 'file', size });
        await reader.skip(padded);
      }
    } else if (type === '2') {
      if (size !== 0) fail('symlink entry contains data');
      const resolved = resolveSymlink(path, link);
      registerLayerPath(pathIndex, path, false);
      additions.set(path, { type: 'symlink', size: 0, link: resolved });
      await reader.skip(padded);
    } else if (type === '1') {
      if (size !== 0) fail('hardlink entry contains data');
      const target = normalizeArchivePath(link);
      registerLayerPath(pathIndex, path, false);
      additions.set(path, { type: 'hardlink', size: 0, link: target });
      await reader.skip(padded);
    } else {
      fail('unsupported TAR entry type: ' + type);
    }
  }
  if (zeroBlocks !== 2) fail('TAR end marker missing');
  // Consume and validate remaining TAR padding without retaining it.
  while (!(await reader.end())) {
    const chunk = await reader.read(Math.min(BLOCK, reader.buffer.length || BLOCK));
    if (chunk.some((byte) => byte !== 0)) fail('non-zero bytes after TAR end marker');
  }
  applyWhiteouts(rootfs, whiteouts, opaqueDirs);
  applyAdditions(rootfs, additions);
  return rootfs;
}

/** Resolve a rootfs path through symlinked parent directories and link chains. */
export function resolveOciRootfsPath(rootfs, requestedPath) {
  // Container paths are conventionally absolute; rootfs index keys are archive-relative.
  const archivePath = typeof requestedPath === 'string' && requestedPath.startsWith('/')
    ? requestedPath.slice(1)
    : requestedPath;
  const path = normalizeArchivePath(archivePath);
  const visitedLinks = new Set();
  let pending = path.split('/');
  let linksFollowed = 0;

  // Restart from the root whenever a symlink or hardlink is encountered. This
  // models path traversal through links in any component, not just the leaf.
  while (pending.length) {
    const resolved = [];
    let restart = false;
    for (let index = 0; index < pending.length; index++) {
      const component = pending[index];
      const candidate = [...resolved, component].join('/');
      const entry = rootfs.get(candidate);
      if (!entry) fail('missing rootfs path: ' + requestedPath);

      if (entry.type === 'symlink' || entry.type === 'hardlink') {
        if (visitedLinks.has(candidate)) fail('link cycle while resolving ' + requestedPath);
        if (++linksFollowed > 64) fail('link chain too deep while resolving ' + requestedPath);
        visitedLinks.add(candidate);
        const target = entry.link ? entry.link.split('/') : [];
        pending = [...target, ...pending.slice(index + 1)];
        restart = true;
        break;
      }
      if (entry.type === 'directory') {
        if (index === pending.length - 1) fail('rootfs path is a directory, not a regular file: ' + requestedPath);
        resolved.push(component);
        continue;
      }
      if (entry.type === 'file') {
        if (index !== pending.length - 1) fail('rootfs path parent is not a directory: ' + requestedPath);
        return { path: candidate, entry };
      }
      fail('unsupported rootfs entry type');
    }
    if (!restart) break;
  }
  fail('rootfs path is a directory, not a regular file: ' + requestedPath);
}
