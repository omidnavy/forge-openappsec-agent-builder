import { acquireJobStoreLock, clearJobCancellationRequest, createJob, getJob, listJobCancellationRequests, recordJobProgress, transitionJob, isTerminalJobState } from './job-store.js';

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
  let storeLockPromise = null;
  let storeLock = null;
  let cancellationPollTimer = null;
  let cancellationPollTask = null;

  function ensureStoreLock() {
    if (!storeLockPromise) {
      storeLockPromise = acquireJobStoreLock({ storeDirectory }).then((lock) => {
        storeLock = lock;
        startCancellationPolling();
        return lock;
      });
    }
    return storeLockPromise;
  }

  function notifyIdle() {
    if (queue.length !== 0 || active.size !== 0) return;
    for (const resolvePromise of idleWaiters) resolvePromise();
    idleWaiters.clear();
  }

  let dispatchTail = Promise.resolve();

  function finish(entry) {
    active.delete(entry.job.id);
    schedule();
  }

  async function persistFailure(entry, error) {
    try {
      const record = await getJob({ storeDirectory, jobId: entry.job.id });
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
  }

  async function complete(entry, runPromise) {
    try {
      const result = await runPromise;
      const record = await getJob({ storeDirectory, jobId: entry.job.id });
      if (record.state === 'cancelling') {
        await transitionJob({ storeDirectory, jobId: entry.job.id, expectedState: 'cancelling', nextState: 'cancelled' });
        return;
      }
      if (record.state !== 'running') return;
      await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'running',
        nextState: 'verifying', stage: 'verification',
      });
      await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'verifying',
        nextState: 'succeeded', result,
      });
    } catch (error) {
      await persistFailure(entry, error);
    } finally {
      finish(entry);
    }
  }

  async function activate(entry) {
    try {
      let record = await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'queued',
        nextState: 'preparing', stage: 'preparing',
      });
      if (entry.controller.signal.aborted || isTerminalJobState(record.state)) {
        finish(entry);
        return;
      }
      record = await transitionJob({
        storeDirectory, jobId: entry.job.id, expectedState: 'preparing',
        nextState: 'running', stage: 'build',
      });
      if (entry.controller.signal.aborted || isTerminalJobState(record.state)) {
        if (record.state === 'cancelling') {
          await transitionJob({ storeDirectory, jobId: entry.job.id, expectedState: 'cancelling', nextState: 'cancelled' });
        }
        finish(entry);
        return;
      }
      let runPromise;
      try {
        runPromise = Promise.resolve(runJob(record, {
          signal: entry.controller.signal,
          reportProgress: ({ stage, action }) => recordJobProgress({ storeDirectory, jobId: entry.job.id, stage, action }),
        }));
      } catch (error) {
        runPromise = Promise.reject(error);
      }
      void complete(entry, runPromise);
    } catch (error) {
      await persistFailure(entry, error);
      finish(entry);
    }
  }

  function schedule() {
    while (active.size < concurrency && queue.length > 0) {
      const entry = queue.shift();
      active.set(entry.job.id, entry);
      dispatchTail = dispatchTail.then(() => activate(entry));
    }
    notifyIdle();
  }

  async function submit({ product, version, buildIdentity }) {
    if (closed) throw new Error('Forge job scheduler is closed');
    await ensureStoreLock();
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
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = await getJob({ storeDirectory, jobId });
      if (isTerminalJobState(record.state)) return false;
      if (record.state === 'cancelling') {
        entry.controller.abort();
        return true;
      }
      const nextState = record.state === 'queued' || record.state === 'preparing'
        ? 'cancelled'
        : record.state === 'running'
          ? 'cancelling'
          : null;
      if (!nextState) return false;
      try {
        await transitionJob({
          storeDirectory, jobId, expectedState: record.state, nextState,
        });
        entry.controller.abort();
        return true;
      } catch (error) {
        const latest = await getJob({ storeDirectory, jobId });
        if (latest.state === record.state) throw error;
      }
    }
    return false;
  }


  async function drainCancellationRequests() {
    const requests = await listJobCancellationRequests({ storeDirectory });
    for (const request of requests) {
      let record;
      try {
        record = await getJob({ storeDirectory, jobId: request.job_id });
      } catch (error) {
        if (error.code === 'ENOENT') {
          await clearJobCancellationRequest({ storeDirectory, jobId: request.job_id, token: request.token });
          continue;
        }
        throw error;
      }
      if (isTerminalJobState(record.state) || record.state === 'verifying') {
        await clearJobCancellationRequest({ storeDirectory, jobId: request.job_id, token: request.token });
        continue;
      }
      if (await cancel(request.job_id)) {
        await clearJobCancellationRequest({ storeDirectory, jobId: request.job_id, token: request.token });
      }
    }
  }

  function triggerCancellationPoll() {
    if (cancellationPollTask) return cancellationPollTask;
    cancellationPollTask = drainCancellationRequests()
      .catch(() => {
        // Keep failed or malformed requests on disk; the next poll can retry transient store errors.
      })
      .finally(() => { cancellationPollTask = null; });
    return cancellationPollTask;
  }

  function startCancellationPolling() {
    if (cancellationPollTimer) return;
    cancellationPollTimer = setInterval(() => { void triggerCancellationPoll(); }, 150);
    cancellationPollTimer.unref?.();
    void triggerCancellationPoll();
  }

  async function stopCancellationPolling() {
    if (cancellationPollTimer) clearInterval(cancellationPollTimer);
    cancellationPollTimer = null;
    if (cancellationPollTask) await cancellationPollTask;
  }

  function waitForIdle() {
    if (queue.length === 0 && active.size === 0) return Promise.resolve();
    return new Promise((resolvePromise) => idleWaiters.add(resolvePromise));
  }

  async function shutdown({ cancelPending = false } = {}) {
    closed = true;
    const shutdownErrors = [];
    if (cancelPending) {
      const pending = queue.splice(0);
      for (const entry of pending) {
        try {
          await transitionJob({
            storeDirectory, jobId: entry.job.id, expectedState: 'queued', nextState: 'cancelled',
          });
        } catch (error) {
          shutdownErrors.push(error);
        }
        entry.controller.abort();
      }
      for (const [jobId] of active) {
        try { await cancel(jobId); }
        catch (error) { shutdownErrors.push(error); }
      }
    }
    await waitForIdle();
    await stopCancellationPolling();
    if (storeLock) {
      const lock = storeLock;
      storeLock = null;
      await lock.release();
    }
    if (shutdownErrors.length) {
      throw new AggregateError(shutdownErrors, 'Forge scheduler shutdown encountered cancellation errors');
    }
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
