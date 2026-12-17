import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireJobStoreLock, clearJobCancellationRequest, createJob, getJob, isTerminalJobState, listJobCancellationRequests, listJobs, recordJobProgress, requestJobCancellation, transitionJob } from '../src/job-store.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-jobs-'));
  return { root, store: join(root, 'jobs'), cleanup: () => rm(root, { recursive: true, force: true }) };
}
const identity = { product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64) };

test('creates a durable queued record with stable identity and creation event', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    assert.match(job.id, /^[0-9a-f-]{36}$/);
    assert.equal(job.state, 'queued');
    assert.equal(job.events[0].type, 'created');
    assert.deepEqual(await getJob({ storeDirectory: data.store, jobId: job.id }), job);
  } finally { await data.cleanup(); }
});

test('rejects invalid identity fields and persists no caller-supplied arbitrary data', async () => {
  const data = await fixture();
  try {
    await assert.rejects(createJob({ storeDirectory: data.store, ...identity, product: '../secret' }), /product ID/);
    const job = await createJob({ storeDirectory: data.store, ...identity });
    const text = await readFile(join(data.store, job.id + '.json'), 'utf8');
    assert.equal(text.includes('environment'), false);
    assert.equal(text.includes('password'), false);
  } finally { await data.cleanup(); }
});

test('enforces legal transitions and records ordered durable event history', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    await assert.rejects(transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'running' }), /Illegal Forge job transition/);
    const preparing = await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing', stage: 'snapshot' });
    const running = await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'running', expectedState: 'preparing', stage: 'build' });
    const verifying = await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'verifying', stage: 'oci_verify' });
    await assert.rejects(transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'succeeded', result: { manifest_digest: 'sha256:' + 'b'.repeat(64), secret: 'must-not-persist' } }), /Unsupported Forge job result field/);
    const succeeded = await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'succeeded', result: { manifest_digest: 'sha256:' + 'b'.repeat(64) } });
    assert.equal(preparing.events.length, 2);
    assert.equal(running.events.length, 3);
    assert.equal(verifying.events.length, 4);
    assert.equal(succeeded.events.length, 5);
    assert.equal((await getJob({ storeDirectory: data.store, jobId: job.id })).state, 'succeeded');
    assert.equal(isTerminalJobState('succeeded'), true);
    await assert.rejects(transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'queued' }), /Illegal Forge job transition/);
  } finally { await data.cleanup(); }
});

test('supports queued cancellation and structured failure without raw stderr', async () => {
  const data = await fixture();
  try {
    const cancelled = await createJob({ storeDirectory: data.store, ...identity });
    await transitionJob({ storeDirectory: data.store, jobId: cancelled.id, nextState: 'cancelled' });
    assert.equal(isTerminalJobState((await getJob({ storeDirectory: data.store, jobId: cancelled.id })).state), true);
    const failed = await createJob({ storeDirectory: data.store, ...identity });
    await transitionJob({ storeDirectory: data.store, jobId: failed.id, nextState: 'preparing' });
    const record = await transitionJob({
      storeDirectory: data.store, jobId: failed.id, nextState: 'failed',
      failure: { code: 'BUILD_PREPARATION_FAILED', stage: 'snapshot', exit_code: 2, stderr: 'secret=do-not-store' },
    });
    assert.deepEqual(record.failure, { code: 'BUILD_PREPARATION_FAILED', stage: 'snapshot', exit_code: 2 });
    assert.equal(JSON.stringify(record).includes('do-not-store'), false);
  } finally { await data.cleanup(); }
});

test('requires result and failure evidence for terminal states', async () => {
  const data = await fixture();
  try {
    const succeeded = await createJob({ storeDirectory: data.store, ...identity });
    await transitionJob({ storeDirectory: data.store, jobId: succeeded.id, nextState: 'preparing' });
    await transitionJob({ storeDirectory: data.store, jobId: succeeded.id, nextState: 'running' });
    await transitionJob({ storeDirectory: data.store, jobId: succeeded.id, nextState: 'verifying' });
    await assert.rejects(transitionJob({ storeDirectory: data.store, jobId: succeeded.id, nextState: 'succeeded' }), /requires a result/);
    const failed = await createJob({ storeDirectory: data.store, ...identity });
    await transitionJob({ storeDirectory: data.store, jobId: failed.id, nextState: 'preparing' });
    await assert.rejects(transitionJob({ storeDirectory: data.store, jobId: failed.id, nextState: 'failed' }), /requires structured failure/);
  } finally { await data.cleanup(); }
});

test('detects optimistic conflicts and serializes concurrent transitions', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    const attempts = await Promise.allSettled([
      transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing', expectedState: 'queued' }),
      transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing', expectedState: 'queued' }),
    ]);
    assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter((item) => item.status === 'rejected').length, 1);
    assert.equal((await getJob({ storeDirectory: data.store, jobId: job.id })).events.length, 2);
  } finally { await data.cleanup(); }
});

test('lists jobs stably and rejects symlinked or tampered records', async () => {
  const data = await fixture();
  try {
    const first = await createJob({ storeDirectory: data.store, ...identity });
    const second = await createJob({ storeDirectory: data.store, ...identity });
    const jobs = await listJobs({ storeDirectory: data.store });
    const expected = [first, second].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    assert.deepEqual(jobs.map((item) => item.id), expected.map((item) => item.id));
    await rm(join(data.store, second.id + '.json'));
    await symlink(join(data.root, 'outside.json'), join(data.store, second.id + '.json'));
    await writeFile(join(data.root, 'outside.json'), JSON.stringify(second));
    await assert.rejects(getJob({ storeDirectory: data.store, jobId: second.id }), /regular file/);
    await rm(join(data.store, first.id + '.json'));
    await writeFile(join(data.store, first.id + '.json'), '{"schema_version":99}');
    await assert.rejects(getJob({ storeDirectory: data.store, jobId: first.id }), /Invalid or unsupported/);
    const linkRoot = join(data.root, 'linked-store');
    await mkdir(linkRoot);
    const symlinkRoot = join(data.root, 'store-link');
    await symlink(linkRoot, symlinkRoot);
    await assert.rejects(listJobs({ storeDirectory: symlinkRoot }), /real directory/);
  } finally { await data.cleanup(); }
});


test('accepts the provider artifact kind used by Forge build recipes in succeeded job results', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing' });
    await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'running' });
    await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'verifying' });
    const succeeded = await transitionJob({
      storeDirectory: data.store,
      jobId: job.id,
      nextState: 'succeeded',
      result: { manifest_digest: 'sha256:' + 'b'.repeat(64), artifact_kind: 'provider' },
    });
    assert.equal(succeeded.result.artifact_kind, 'provider');
  } finally { await data.cleanup(); }
});



test('records idempotent cancellation requests only while a matching local scheduler owns the store', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    await assert.rejects(
      requestJobCancellation({ storeDirectory: data.store, jobId: job.id }),
      (error) => error.code === 'FORGE_JOB_CONFLICT' && /No active Forge job scheduler owns this store/.test(error.message)
    );
    const writer = await acquireJobStoreLock({ storeDirectory: data.store });
    try {
      const first = await requestJobCancellation({ storeDirectory: data.store, jobId: job.id });
      const second = await requestJobCancellation({ storeDirectory: data.store, jobId: job.id });
      assert.equal(first.status, 'requested');
      assert.equal(second.status, 'already_requested');
      const requests = await listJobCancellationRequests({ storeDirectory: data.store });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].job_id, job.id);
      assert.deepEqual((await listJobs({ storeDirectory: data.store })).map((record) => record.id), [job.id]);
      assert.equal(await clearJobCancellationRequest({
        storeDirectory: data.store, jobId: job.id, token: '00000000-0000-4000-8000-000000000000',
      }), false);
      assert.equal(await clearJobCancellationRequest({
        storeDirectory: data.store, jobId: job.id, token: requests[0].token,
      }), true);
      assert.deepEqual(await listJobCancellationRequests({ storeDirectory: data.store }), []);
    } finally {
      await writer.release();
    }
  } finally { await data.cleanup(); }
});


test('refuses cancellation when the active writer has no verifiable process scope', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    await writeFile(join(data.store, '.forge.lock'), JSON.stringify({
      schema_version: 1,
      pid: process.pid,
      hostname: hostname(),
      pid_namespace: null,
      boot_id: null,
      token: '44444444-4444-4444-8444-444444444444',
      started_at: new Date().toISOString(),
    }) + '\n');
    await assert.rejects(
      requestJobCancellation({ storeDirectory: data.store, jobId: job.id }),
      /PID namespace or boot identity cannot be verified/
    );
  } finally { await data.cleanup(); }
});

test('rejects cancellation requests for terminal jobs', async () => {
  const data = await fixture();
  try {
    const writer = await acquireJobStoreLock({ storeDirectory: data.store });
    try {
      const job = await createJob({ storeDirectory: data.store, ...identity });
      await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing' });
      await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'running' });
      await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'verifying' });
      await transitionJob({
        storeDirectory: data.store, jobId: job.id, nextState: 'succeeded',
        result: { manifest_digest: 'sha256:' + 'b'.repeat(64) },
      });
      await assert.rejects(
        requestJobCancellation({ storeDirectory: data.store, jobId: job.id }),
        (error) => error.code === 'FORGE_JOB_CONFLICT' && /cannot be cancelled from state succeeded/.test(error.message)
      );
    } finally {
      await writer.release();
    }
  } finally { await data.cleanup(); }
});


test('records structured progress without free-form output and bounds event history', async () => {
  const data = await fixture();
  try {
    const job = await createJob({ storeDirectory: data.store, ...identity });
    assert.equal(await recordJobProgress({
      storeDirectory: data.store, jobId: job.id, stage: 'context_snapshot', action: 'started',
    }), false);
    await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'preparing', stage: 'preparing' });
    await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState: 'running', stage: 'build' });
    for (let index = 0; index < 24; index += 1) {
      await recordJobProgress({
        storeDirectory: data.store, jobId: job.id,
        stage: 'stage_' + index, action: index % 2 ? 'completed' : 'started',
      });
    }
    const stored = await getJob({ storeDirectory: data.store, jobId: job.id });
    assert.equal(stored.state, 'running');
    assert.equal(stored.stage, 'stage_23');
    assert.equal(stored.events.length, 16);
    assert.deepEqual(stored.events[0], job.events[0]);
    assert.deepEqual(stored.events.at(-1), {
      at: stored.events.at(-1).at, type: 'progress', stage: 'stage_23', action: 'completed',
    });
    assert.equal(JSON.stringify(stored).includes('raw output'), false);
    await assert.rejects(recordJobProgress({
      storeDirectory: data.store, jobId: job.id, stage: 'invalid stage with spaces', action: 'started',
    }), /progress stage/);
    await assert.rejects(recordJobProgress({
      storeDirectory: data.store, jobId: job.id, stage: 'buildkit_build', action: 'message',
    }), /progress action/);
  } finally { await data.cleanup(); }
});

test('allows every nonterminal job state to transition to interrupted with safe evidence', async () => {
  const data = await fixture();
  try {
    const transitions = [
      ['queued', []],
      ['preparing', [['preparing', 'snapshot']]],
      ['running', [['preparing', 'snapshot'], ['running', 'build']]],
      ['verifying', [['preparing', 'snapshot'], ['running', 'build'], ['verifying', 'verification']]],
      ['cancelling', [['preparing', 'snapshot'], ['running', 'build'], ['cancelling', 'build']]],
    ];
    for (const [state, steps] of transitions) {
      const job = await createJob({ storeDirectory: data.store, ...identity });
      for (const [nextState, stage] of steps) {
        await transitionJob({ storeDirectory: data.store, jobId: job.id, nextState, stage });
      }
      const interrupted = await transitionJob({
        storeDirectory: data.store, jobId: job.id, expectedState: state,
        nextState: 'interrupted', stage: 'recovery',
        failure: { code: 'FORGE_PROCESS_RESTARTED', stage: 'recovery' },
      });
      assert.equal(interrupted.state, 'interrupted');
      assert.equal(interrupted.failure.code, 'FORGE_PROCESS_RESTARTED');
      assert.equal(isTerminalJobState(interrupted.state), true);
    }
  } finally { await data.cleanup(); }
});
