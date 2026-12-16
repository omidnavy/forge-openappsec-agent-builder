import { createJob, getJob, transitionJob, isTerminalJobState } from './job-store.js';

const MAX_CONCURRENCY = 64;
const RESULT = Object.freeze({ manifest_digest: 'sha256:' + '0'.repeat(64) });

function validateOptions({ storeDirectory, concurrency, runJob }) {
  if (typeof storeDirectory !== 'string' || storeDirectory.length === 0) throw new Error('A Forge job store directory is required');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) throw new Error('Forge job concurrency must be an integer from 1 to 64');
  if (typeof runJob !== 'function') throw new Error('Forge job scheduler requires a runJob function');
}

function failureEvidence(error, stage) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code
    : 'BUILD_EXECUTION_FAILED';
  return { code, stage };
}

/**
 * Create a fair, in-process FIFO scheduler for persisted Forge jobs.
 * The runner must pass context.signal to cancellable work (for BuildKit,
 * executeBuildKitInvocation). Job records intentionally contain no callbacks,
 * plans, credentials, environment variables, or process output.
 */
export function createJobScheduler({ storeDirectory, concurrency = 1, runJob }) {
  validateOptions({ storeDirectory, concurrency, runJob });
  const queue = [];
  const active = new Map();
  const idleWaiters = new Set();
  let closed = false;

  function notifyIdle() {
    if (queue.length !== 0 || active.size !== 0) return;
    for (const resolvePromise of idleWaiters) resolvePromise();
    idleWaiters.clear();
  }

  function schedule() {
    while (!closed && active.size < concurrency && queue.length > 0) {
      const entry = queue.shift();
      active.set(entry.job.id, entry);
      void execute(entry);
    }
    notifyIdle();
  }

  async function execute(entry) {
    let record;
    try {
      record = await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'queued',
        nextState: 'preparing', stage: 'preparing',
      });
      if (entry.controller.signal.aborted || isTerminalJobState(record.state)) return;
      record = await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'preparing',
        nextState: 'running', stage: 'build',
      });
      const result = await runJob(record, { signal: entry.controller.signal });
      record = await getJob({ storeDirectory, jobId: entry.job.id });
      if (record.state === 'cancelling') {
        await transitionJob({ storeDirectory, jobId: entry.job.id, expectedState: 'cancelling', nextState: 'cancelled' });
        return;
      }
      if (record.state !== 'running') return;
      record = await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'running',
        nextState: 'verifying', stage: 'verification',
      });
      await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'verifying',
        nextState: 'succeeded', result,
      });
    } catch (error) {
      try {
        record = await getJob({ storeDirectory, jobId: entry.job.id });
        if (isTerminalJobState(record.state)) return;
        if (record.state === 'cancelling') {
          await transitionJob({ storeDirectory, jobId: entry.job.id, expectedState: 'cancelling', nextState: 'cancelled' });
          return;
        }
        if (['preparing', 'running', 'verifying'].includes(record.state)) {
          await transitionJob({
            storeDirectory, jobId: entry.job.id, expectedState: record.state,
            nextState: 'failed', stage: record.stage || 'build',
            failure: failureEvidence(error, record.stage || 'build'),
          });
        }
      } catch {
        // Preserve the original job record if the store itself is unavailable.
      }
    } finally {
      active.delete(entry.job.id);
      schedule();
    }
  }

  async function submit({ product, version, buildIdentity }) {
    if (closed) throw new Error('Forge job scheduler is closed');
    const job = await createJob({ storeDirectory, product, version, buildIdentity });
    const entry = { job, controller: new AbortController() };
    queue.push(entry);
    schedule();
    return job;
  }

  async function cancel(jobId) {
    const queuedIndex = queue.findIndex((entry) => entry.job.id === jobId);
    if (queuedIndex !== -1) {
      const [entry] = queue.splice(queuedIndex, 1);
      await transitionJob({
        storeDirectory, jobId, expectedState: 'queued', nextState: 'cancelled',
      });
      entry.controller.abort();
      notifyIdle();
      return true;
    }
    const entry = active.get(jobId);
    if (!entry) return false;
    let record = await getJob({ storeDirectory, jobId });
    if (record.state === 'queued') {
      await transitionJob({ storeDirectory, jobId, expectedState: 'queued', nextState: 'cancelled' });
      entry.controller.abort();
      return true;
    }
    if (record.state === 'preparing') {
      await transitionJob({ storeDirectory, jobId, expectedState: 'preparing', nextState: 'cancelled' });
      entry.controller.abort();
      return true;
    }
    if (record.state === 'running') {
      await transitionJob({ storeDirectory, jobId, expectedState: 'running', nextState: 'cancelling' });
      entry.controller.abort();
      return true;
    }
    if (record.state === 'cancelling') {
      entry.controller.abort();
      return true;
    }
    return false;
  }

  function waitForIdle() {
    if (queue.length === 0 && active.size === 0) return Promise.resolve();
    return new Promise((resolvePromise) => idleWaiters.add(resolvePromise));
  }

  async function shutdown({ cancelPending = false } = {}) {
    closed = true;
    if (cancelPending) {
      const pending = queue.splice(0);
      for (const entry of pending) {
        await transitionJob({
          storeDirectory, jobId: entry.job.id, expectedState: 'queued', nextState: 'cancelled',
        });
        entry.controller.abort();
      }
      for (const [jobId] of active) await cancel(jobId);
    }
    await waitForIdle();
  }

  return Object.freeze({
    submit,
    cancel,
    waitForIdle,
    shutdown,
    get pendingCount() { return queue.length; },
    get activeCount() { return active.size; },
    get concurrency() { return concurrency; },
  });
}
