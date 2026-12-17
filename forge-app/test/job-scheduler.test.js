import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJobScheduler } from '../src/job-scheduler.js';
import { getJob } from '../src/job-store.js';

const digest = 'a'.repeat(64);
const result = { manifest_digest: 'sha256:' + digest };
const identity = (n) => ({ product: 'forge-test-' + n, version: '1.0.0', buildIdentity: digest });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'forge-scheduler-'));
  return { directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
async function waitUntil(predicate, { timeoutMs = 5000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  } while (Date.now() < deadline);
  if (predicate()) return;
  throw new Error('Timed out waiting for scheduler condition');
}

test('runs queued jobs in FIFO order and never exceeds configured concurrency', async () => {
  const f = await fixture();
  try {
    const gate = deferred();
    const starts = [];
    let running = 0;
    let maximum = 0;
    const scheduler = createJobScheduler({
      storeDirectory: f.directory, concurrency: 2,
      runJob: async (job) => {
        starts.push(job.product);
        running += 1;
        maximum = Math.max(maximum, running);
        await gate.promise;
        running -= 1;
        return result;
      },
    });
    const jobs = [];
    for (const n of [1, 2, 3, 4]) jobs.push(await scheduler.submit(identity(n)));
    await waitUntil(() => starts.length === 2);
    assert.deepEqual(starts, ['forge-test-1', 'forge-test-2']);
    assert.equal(scheduler.activeCount, 2);
    assert.equal(scheduler.pendingCount, 2);
    gate.resolve();
    await scheduler.waitForIdle();
    assert.deepEqual(starts, ['forge-test-1', 'forge-test-2', 'forge-test-3', 'forge-test-4']);
    assert.equal(maximum, 2);
    for (const job of jobs) assert.equal((await getJob({ storeDirectory: f.directory, jobId: job.id })).state, 'succeeded');
    await scheduler.shutdown();
  } finally { await f.cleanup(); }
});

test('cancels a queued job without invoking its runner', async () => {
  const f = await fixture();
  try {
    const gate = deferred();
    const starts = [];
    const scheduler = createJobScheduler({
      storeDirectory: f.directory, concurrency: 1,
      runJob: async (job) => { starts.push(job.product); await gate.promise; return result; },
    });
    const first = await scheduler.submit(identity(1));
    await waitUntil(() => starts.length === 1);
    const second = await scheduler.submit(identity(2));
    assert.equal(await scheduler.cancel(second.id), true);
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: second.id })).state, 'cancelled');
    gate.resolve();
    await scheduler.waitForIdle();
    assert.deepEqual(starts, ['forge-test-1']);
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: first.id })).state, 'succeeded');
    await scheduler.shutdown();
  } finally { await f.cleanup(); }
});

test('aborts a running job and persists cancelled rather than failed', async () => {
  const f = await fixture();
  try {
    let observedSignal;
    const scheduler = createJobScheduler({
      storeDirectory: f.directory,
      runJob: (_job, { signal }) => new Promise((_resolve, reject) => {
        observedSignal = signal;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
      }),
    });
    const job = await scheduler.submit(identity(1));
    await waitUntil(() => observedSignal !== undefined);
    assert.equal(await scheduler.cancel(job.id), true);
    await scheduler.waitForIdle();
    assert.equal(observedSignal.aborted, true);
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: job.id })).state, 'cancelled');
    await scheduler.shutdown();
  } finally { await f.cleanup(); }
});

test('records structured failure evidence without persisting exception messages', async () => {
  const f = await fixture();
  try {
    const scheduler = createJobScheduler({
      storeDirectory: f.directory,
      runJob: async () => { throw Object.assign(new Error('contains private output'), { code: 'PROVIDER_BUILD_FAILED' }); },
    });
    const job = await scheduler.submit(identity(1));
    await scheduler.waitForIdle();
    const stored = await getJob({ storeDirectory: f.directory, jobId: job.id });
    assert.equal(stored.state, 'failed');
    assert.deepEqual(stored.failure, { code: 'PROVIDER_BUILD_FAILED', stage: 'build' });
    assert.equal(JSON.stringify(stored).includes('contains private output'), false);
    await scheduler.shutdown();
  } finally { await f.cleanup(); }
});


test('passes a structured progress reporter into the active job runner', async () => {
  const f = await fixture();
  try {
    const scheduler = createJobScheduler({
      storeDirectory: f.directory,
      runJob: async (_job, { reportProgress }) => {
        await reportProgress({ stage: 'context_snapshot', action: 'started' });
        await reportProgress({ stage: 'context_snapshot', action: 'completed' });
        return result;
      },
    });
    const job = await scheduler.submit(identity(1));
    await scheduler.waitForIdle();
    const stored = await getJob({ storeDirectory: f.directory, jobId: job.id });
    assert.equal(stored.state, 'succeeded');
    assert.deepEqual(stored.events.filter((event) => event.type === 'progress').map(({ stage, action }) => ({ stage, action })), [
      { stage: 'context_snapshot', action: 'started' },
      { stage: 'context_snapshot', action: 'completed' },
    ]);
    await scheduler.shutdown();
  } finally { await f.cleanup(); }
});

test('rejects invalid concurrency and closes admission during shutdown', async () => {
  const f = await fixture();
  try {
    assert.throws(() => createJobScheduler({ storeDirectory: f.directory, concurrency: 0, runJob: async () => result }), /concurrency/);
    const scheduler = createJobScheduler({ storeDirectory: f.directory, runJob: async () => result });
    await scheduler.shutdown();
    await assert.rejects(scheduler.submit(identity(1)), /closed/);
  } finally { await f.cleanup(); }
});


test('shutdown stops new admission but drains already queued work by default', async () => {
  const f = await fixture();
  try {
    const gate = deferred();
    const starts = [];
    const scheduler = createJobScheduler({
      storeDirectory: f.directory, concurrency: 1,
      runJob: async (job) => { starts.push(job.product); await gate.promise; return result; },
    });
    const first = await scheduler.submit(identity(1));
    await waitUntil(() => starts.length === 1);
    const second = await scheduler.submit(identity(2));
    const stopping = scheduler.shutdown();
    gate.resolve();
    await stopping;
    assert.deepEqual(starts, ['forge-test-1', 'forge-test-2']);
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: first.id })).state, 'succeeded');
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: second.id })).state, 'succeeded');
  } finally { await f.cleanup(); }
});


test('holds the exclusive job-store writer lock until shutdown and then releases it', async () => {
  const f = await fixture();
  try {
    const scheduler = createJobScheduler({
      storeDirectory: f.directory,
      runJob: async () => result,
    });
    const job = await scheduler.submit(identity(1));
    await scheduler.waitForIdle();
    const lockPath = join(f.directory, '.forge.lock');
    await assert.rejects(import('node:fs/promises').then(({ open }) => open(lockPath, 'wx')), { code: 'EEXIST' });
    await scheduler.shutdown();
    const handle = await import('node:fs/promises').then(({ open }) => open(lockPath, 'wx'));
    await handle.close();
    assert.equal((await getJob({ storeDirectory: f.directory, jobId: job.id })).state, 'succeeded');
  } finally { await f.cleanup(); }
});
