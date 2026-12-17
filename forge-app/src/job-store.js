import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { lstat, link, mkdir, open, readFile, readlink, readdir, rename, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const JOB_STATES = Object.freeze(['queued', 'preparing', 'running', 'verifying', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const TRANSITIONS = Object.freeze({
  queued: new Set(['preparing', 'cancelled', 'interrupted']),
  preparing: new Set(['running', 'failed', 'cancelled', 'interrupted']),
  running: new Set(['verifying', 'cancelling', 'failed', 'interrupted']),
  verifying: new Set(['succeeded', 'failed', 'interrupted']),
  cancelling: new Set(['cancelled', 'failed', 'interrupted']),
  succeeded: new Set(), failed: new Set(), cancelled: new Set(), interrupted: new Set(),
});
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const locks = new Map();
const now = () => new Date().toISOString();
const MAX_JOB_EVENTS = 16;
const PROGRESS_ACTIONS = new Set(['started', 'completed']);

function cancellationConflict(message) {
  const error = new Error(message);
  error.code = 'FORGE_JOB_CONFLICT';
  return error;
}

function assertJobId(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid Forge job ID');
}
function assertStoreInfo(info) {
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Forge job store must be a real directory, not a symlink');
}
async function ensureStore(directory) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  assertStoreInfo(await lstat(root));
  return root;
}
function jobPath(root, id) { assertJobId(id); return join(root, id + '.json'); }
function validateIdentity({ product, version, buildIdentity }) {
  if (typeof product !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(product)) throw new Error('Invalid Forge job product ID');
  if (typeof version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(version)) throw new Error('Invalid Forge job upstream version');
  if (typeof buildIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(buildIdentity)) throw new Error('Invalid Forge job build identity');
}
function validateResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Forge job result must be an object');
  const allowed = new Set(['manifest_digest', 'layout_digest', 'archive_sha256', 'artifact_kind']);
  for (const [key, value] of Object.entries(result)) {
    if (!allowed.has(key)) throw new Error('Unsupported Forge job result field: ' + key);
    if (key === 'manifest_digest' && (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value))) throw new Error('Invalid Forge job result manifest digest');
    if (key === 'layout_digest' && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) throw new Error('Invalid Forge job result layout digest');
    if (key === 'archive_sha256' && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) throw new Error('Invalid Forge job result archive digest');
    if (key === 'artifact_kind' && !['oci-image', 'provider', 'shared-provider', 'host-bundle', 'attachment'].includes(value)) throw new Error('Invalid Forge job result artifact kind');
  }
  if (!Object.hasOwn(result, 'manifest_digest')) throw new Error('Forge job result requires a manifest digest');
  return result;
}
function validateRecord(record, expectedId) {
  if (!record || record.schema_version !== 1 || record.id !== expectedId || !ID_PATTERN.test(record.id) ||
      !JOB_STATES.includes(record.state) || typeof record.product !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(record.product) ||
      typeof record.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(record.version) ||
      !/^[a-f0-9]{64}$/.test(record.build_identity || '') ||
      typeof record.created_at !== 'string' || Number.isNaN(Date.parse(record.created_at)) ||
      typeof record.updated_at !== 'string' || Number.isNaN(Date.parse(record.updated_at)) ||
      !Array.isArray(record.events) || record.events.length < 1 || record.events.length > MAX_JOB_EVENTS) {
    throw new Error('Invalid or unsupported Forge job record');
  }
  for (const event of record.events) {
    if (!event || typeof event !== 'object' || Number.isNaN(Date.parse(event.at))) throw new Error('Invalid Forge job event history');
    if (event.type === 'progress') {
      if (typeof event.stage !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(event.stage) ||
          !PROGRESS_ACTIONS.has(event.action)) throw new Error('Invalid Forge job progress event');
    } else if (!['created', 'state_changed'].includes(event.type)) {
      throw new Error('Invalid Forge job event history');
    }
  }
  if (record.events[0].type !== 'created' || record.events[0].state !== 'queued') throw new Error('Invalid Forge job creation event');
  if (record.state === 'succeeded') validateResult(record.result);
  if (['failed', 'interrupted'].includes(record.state) && (!record.failure || typeof record.failure !== 'object' || typeof record.failure.code !== 'string')) throw new Error('Failed or interrupted Forge job is missing structured failure evidence');
  return record;
}
function appendBoundedEvent(events, event) {
  const next = [...events, event];
  if (next.length <= MAX_JOB_EVENTS) return next;
  return [next[0], ...next.slice(-(MAX_JOB_EVENTS - 1))];
}

async function readRecord(root, id) {
  const path = jobPath(root, id);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Forge job record must be a regular file');
  return validateRecord(JSON.parse(await readFile(path, 'utf8')), id);
}
async function atomicWrite(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, path);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
async function withJobLock(key, operation) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolvePromise) => { release = resolvePromise; });
  locks.set(key, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (locks.get(key) === current) locks.delete(key);
  }
}

/** Persist only non-secret job identity. Plans, credentials, env and raw output are excluded. */
export async function createJob({ storeDirectory, product, version, buildIdentity }) {
  validateIdentity({ product, version, buildIdentity });
  const root = await ensureStore(storeDirectory);
  const id = randomUUID();
  const timestamp = now();
  const record = {
    schema_version: 1, id, state: 'queued', product, version, build_identity: buildIdentity,
    created_at: timestamp, updated_at: timestamp, result: null, failure: null,
    events: [{ at: timestamp, type: 'created', state: 'queued' }],
  };
  await atomicWrite(jobPath(root, id), record);
  return record;
}
export async function getJob({ storeDirectory, jobId }) {
  return readRecord(await ensureStore(storeDirectory), jobId);
}
export async function listJobs({ storeDirectory }) {
  const root = await ensureStore(storeDirectory);
  const names = (await readdir(root)).filter((name) => name.endsWith('.json') && ID_PATTERN.test(name.slice(0, -5))).sort();
  const records = [];
  for (const name of names) records.push(await readRecord(root, name.slice(0, -5)));
  return records.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}
export async function transitionJob({ storeDirectory, jobId, nextState, expectedState, stage, result, failure }) {
  assertJobId(jobId);
  if (!JOB_STATES.includes(nextState)) throw new Error('Unknown Forge job state: ' + nextState);
  const root = await ensureStore(storeDirectory);
  const path = jobPath(root, jobId);
  return withJobLock(path, async () => {
    const current = await readRecord(root, jobId);
    if (expectedState !== undefined && current.state !== expectedState) throw new Error('Forge job state conflict: expected ' + expectedState + ', found ' + current.state);
    if (!TRANSITIONS[current.state].has(nextState)) throw new Error('Illegal Forge job transition: ' + current.state + ' -> ' + nextState);
    if (stage !== undefined && (typeof stage !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(stage))) throw new Error('Invalid Forge job stage');
    let safeResult = null;
    if (result !== undefined) {
      const encoded = JSON.stringify(result);
      if (!encoded || Buffer.byteLength(encoded) > 65536) throw new Error('Forge job result must be JSON data no larger than 64 KiB');
      safeResult = validateResult(JSON.parse(encoded));
    }
    let safeFailure = null;
    if (failure !== undefined) {
      if (!failure || typeof failure !== 'object' || Array.isArray(failure) || typeof failure.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code)) {
        throw new Error('Forge job failure requires a stable structured error code');
      }
      safeFailure = { code: failure.code };
      if (failure.stage !== undefined) {
        if (typeof failure.stage !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(failure.stage)) throw new Error('Invalid Forge job failure stage');
        safeFailure.stage = failure.stage;
      }
      if (failure.exit_code !== undefined) {
        if (!Number.isInteger(failure.exit_code)) throw new Error('Invalid Forge job failure exit code');
        safeFailure.exit_code = failure.exit_code;
      }
      if (failure.signal !== undefined) {
        if (typeof failure.signal !== 'string' || !/^SIG[A-Z0-9]{1,16}$/.test(failure.signal)) throw new Error('Invalid Forge job failure signal');
        safeFailure.signal = failure.signal;
      }
    }
    if (nextState === 'succeeded' && safeResult === null) throw new Error('A succeeded Forge job requires a result object');
    if (nextState === 'failed' && safeFailure === null) throw new Error('A failed Forge job requires structured failure evidence');
    const timestamp = now();
    if (nextState === 'interrupted' && safeFailure === null) throw new Error('An interrupted Forge job requires structured failure evidence');
    const updated = {
      ...current, state: nextState, updated_at: timestamp,
      ...(stage === undefined ? {} : { stage }),
      ...(nextState === 'succeeded' ? { result: safeResult } : {}),
      ...(['failed', 'interrupted'].includes(nextState) ? { failure: safeFailure } : {}),
      events: appendBoundedEvent(current.events, { at: timestamp, type: 'state_changed', from: current.state, to: nextState, ...(stage === undefined ? {} : { stage }) }),
    };
    validateRecord(updated, jobId);
    await atomicWrite(path, updated);
    return updated;
  });
}

/** Persist bounded progress without accepting free-form messages or process output. */
export async function recordJobProgress({ storeDirectory, jobId, stage, action }) {
  assertJobId(jobId);
  if (typeof stage !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(stage)) throw new Error('Invalid Forge job progress stage');
  if (!PROGRESS_ACTIONS.has(action)) throw new Error('Invalid Forge job progress action');
  const root = await ensureStore(storeDirectory);
  const path = jobPath(root, jobId);
  return withJobLock(path, async () => {
    const current = await readRecord(root, jobId);
    if (current.state !== 'running') return false;
    const timestamp = now();
    const updated = {
      ...current,
      stage,
      updated_at: timestamp,
      events: appendBoundedEvent(current.events, { at: timestamp, type: 'progress', stage, action }),
    };
    validateRecord(updated, jobId);
    await atomicWrite(path, updated);
    return updated;
  });
}

const WRITER_LOCK_FILE = '.forge.lock';
const RECOVERY_LOCK_FILE = '.forge-recovery.lock';
const CANCEL_REQUEST_SUFFIX = '.cancel-request';

async function currentProcessLockScope() {
  const unavailable = { pid_namespace: null, boot_id: null };
  if (process.platform !== 'linux') return unavailable;
  try {
    const [pid_namespace, boot_id] = await Promise.all([
      readlink('/proc/self/ns/pid'),
      readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((value) => value.trim()),
    ]);
    if (!/^pid:\[\d+\]$/.test(pid_namespace) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(boot_id)) {
      return unavailable;
    }
    return { pid_namespace, boot_id };
  } catch {
    return unavailable;
  }
}

async function readLockFile(root, filename) {
  const path = join(root, filename);
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Forge job-store lock must be a regular file');
  const lock = JSON.parse(await readFile(path, 'utf8'));
  const scopeAbsent = (lock?.pid_namespace === undefined || lock?.pid_namespace === null) &&
    (lock?.boot_id === undefined || lock?.boot_id === null);
  const scopeValid = typeof lock?.pid_namespace === 'string' && /^pid:\[\d+\]$/.test(lock.pid_namespace) &&
    typeof lock?.boot_id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lock.boot_id);
  if (!lock || lock.schema_version !== 1 || !Number.isSafeInteger(lock.pid) || lock.pid < 1 ||
      typeof lock.hostname !== 'string' || lock.hostname.length < 1 || lock.hostname.length > 255 ||
      typeof lock.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(lock.token) ||
      typeof lock.started_at !== 'string' || Number.isNaN(Date.parse(lock.started_at)) ||
      (!scopeAbsent && !scopeValid)) {
    throw new Error('Invalid Forge job-store lock record; refusing unsafe recovery');
  }
  return lock;
}

async function createExclusiveLock(root, filename) {
  const path = join(root, filename);
  const scope = await currentProcessLockScope();
  const lock = {
    schema_version: 1, pid: process.pid, hostname: hostname(), ...scope,
    token: randomUUID(), started_at: now(),
  };
  let handle;
  let created = false;
  try {
    handle = await open(path, 'wx', 0o600);
    created = true;
    await handle.writeFile(JSON.stringify(lock) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (created) await rm(path, { force: true }).catch(() => {});
    if (error.code === 'EEXIST') {
      throw new Error('Forge job store is locked (' + filename + ' exists); inspect its PID/host before recovery');
    }
    throw error;
  }
  let released = false;
  return Object.freeze({
    lock,
    async release() {
      if (released) return;
      const current = await readLockFile(root, filename);
      if (!current || current.token !== lock.token) {
        throw new Error('Forge job-store lock ownership changed; refusing to remove another process lock');
      }
      await unlink(path);
      released = true;
    },
  });
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true;
  }
}


function cancellationRequestPath(root, jobId) {
  assertJobId(jobId);
  return join(root, jobId + CANCEL_REQUEST_SUFFIX);
}

async function readCancellationRequest(root, jobId) {
  const path = cancellationRequestPath(root, jobId);
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('Forge cancellation request must be a regular file');
  }
  const request = JSON.parse(await readFile(path, 'utf8'));
  if (!request || request.schema_version !== 1 || request.job_id !== jobId ||
      typeof request.token !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.token) ||
      typeof request.requested_at !== 'string' || Number.isNaN(Date.parse(request.requested_at))) {
    throw new Error('Invalid Forge cancellation request; refusing to process it');
  }
  return request;
}

async function requireActiveLocalWriter(root) {
  if (await readLockFile(root, RECOVERY_LOCK_FILE)) {
    throw cancellationConflict('Forge job-store recovery is in progress; cancellation requests are unavailable');
  }
  const writer = await readLockFile(root, WRITER_LOCK_FILE);
  if (!writer) {
    throw cancellationConflict('No active Forge job scheduler owns this store; cancellation is only available while a build is running');
  }
  if (writer.hostname !== hostname()) {
    throw cancellationConflict('Forge job scheduler belongs to another host; refusing remote cancellation');
  }
  if (!processIsAlive(writer.pid)) {
    throw cancellationConflict('Forge job scheduler is no longer running; recover interrupted jobs before continuing');
  }
  const scope = await currentProcessLockScope();
  if (!scope.pid_namespace || !scope.boot_id ||
      writer.pid_namespace !== scope.pid_namespace || writer.boot_id !== scope.boot_id) {
    throw cancellationConflict('Forge job scheduler PID namespace or boot identity cannot be verified; refusing cancellation');
  }
  return writer;
}

/** Record a same-host cancellation request for the active scheduler to process. */
export async function requestJobCancellation({ storeDirectory, jobId }) {
  assertJobId(jobId);
  const root = await ensureStore(storeDirectory);
  await requireActiveLocalWriter(root);
  const job = await readRecord(root, jobId);
  if (job.state === 'cancelling') {
    return { status: 'already_cancelling', job_id: jobId };
  }
  if (!['queued', 'preparing', 'running'].includes(job.state)) {
    throw cancellationConflict('Forge job cannot be cancelled from state ' + job.state);
  }

  const requestedAt = now();
  const request = {
    schema_version: 1,
    job_id: jobId,
    requested_at: requestedAt,
    token: randomUUID(),
  };
  const path = cancellationRequestPath(root, jobId);
  const temporary = path + '.' + request.token + '.tmp';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(request) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await link(temporary, path);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (error.code === 'EEXIST') {
      const existing = await readCancellationRequest(root, jobId);
      if (existing) {
        return { status: 'already_requested', job_id: jobId, requested_at: existing.requested_at };
      }
    }
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return { status: 'requested', job_id: jobId, requested_at: requestedAt };
}

export async function listJobCancellationRequests({ storeDirectory }) {
  const root = await ensureStore(storeDirectory);
  const names = (await readdir(root))
    .filter((name) => name.endsWith(CANCEL_REQUEST_SUFFIX) &&
      ID_PATTERN.test(name.slice(0, -CANCEL_REQUEST_SUFFIX.length)))
    .sort();
  const requests = [];
  for (const name of names) {
    const jobId = name.slice(0, -CANCEL_REQUEST_SUFFIX.length);
    const request = await readCancellationRequest(root, jobId);
    if (request) requests.push(request);
  }
  return requests;
}

export async function clearJobCancellationRequest({ storeDirectory, jobId, token }) {
  assertJobId(jobId);
  const root = await ensureStore(storeDirectory);
  const request = await readCancellationRequest(root, jobId);
  if (!request || (token !== undefined && request.token !== token)) return false;
  await unlink(cancellationRequestPath(root, jobId));
  return true;
}

export async function acquireJobStoreLock({ storeDirectory }) {
  const root = await ensureStore(storeDirectory);
  if (await readLockFile(root, RECOVERY_LOCK_FILE)) {
    throw new Error('Forge job-store recovery is in progress; refusing new build admission');
  }
  const writer = await createExclusiveLock(root, WRITER_LOCK_FILE);
  try {
    if (await readLockFile(root, RECOVERY_LOCK_FILE)) {
      await writer.release();
      throw new Error('Forge job-store recovery started during writer admission; retry after it completes');
    }
    return writer;
  } catch (error) {
    if (error.message.includes('recovery')) throw error;
    await writer.release().catch(() => {});
    throw error;
  }
}

export async function recoverInterruptedJobs({ storeDirectory }) {
  const root = await ensureStore(storeDirectory);
  const recovery = await createExclusiveLock(root, RECOVERY_LOCK_FILE);
  try {
    const writer = await readLockFile(root, WRITER_LOCK_FILE);
    if (writer) {
      if (writer.hostname !== hostname()) {
        throw new Error('Forge job store is owned by another host; refusing automatic recovery');
      }
      if (processIsAlive(writer.pid)) {
        throw new Error('Forge job store is owned by a live process (PID ' + writer.pid + '); refusing recovery');
      }
      const currentScope = await currentProcessLockScope();
      if (!currentScope.pid_namespace || !currentScope.boot_id ||
          writer.pid_namespace !== currentScope.pid_namespace || writer.boot_id !== currentScope.boot_id) {
        throw new Error('Forge job-store PID namespace or boot identity cannot be verified; refusing stale-lock removal');
      }
      await unlink(join(root, WRITER_LOCK_FILE));
    }
    const jobs = await listJobs({ storeDirectory: root });
    const recovered = [];
    for (const job of jobs) {
      if (isTerminalJobState(job.state)) continue;
      const stage = job.stage || 'recovery';
      recovered.push(await transitionJob({
        storeDirectory: root, jobId: job.id, expectedState: job.state,
        nextState: 'interrupted', stage,
        failure: { code: 'FORGE_PROCESS_RESTARTED', stage },
      }));
    }
    return { recovered_count: recovered.length, jobs: recovered };
  } finally {
    await recovery.release();
  }
}

export function isTerminalJobState(state) { return TERMINAL.has(state); }
