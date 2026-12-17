import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startForgeApiServer } from '../src/api-server.js';
import { createJob, getJob, recordJobProgress, transitionJob, acquireJobStoreLock } from '../src/job-store.js';
import { createJobScheduler } from '../src/job-scheduler.js';

const TOKEN = 'forge-test-token-' + 'a'.repeat(32);

async function withApi(callback) {
  const root = await mkdtemp(join(tmpdir(), 'forge-api-test-'));
  const storeDirectory = join(root, 'jobs');
  const server = await startForgeApiServer({ storeDirectory, token: TOKEN, port: 0 });
  const address = server.address();
  try {
    assert.equal(address.address, '127.0.0.1');
    await callback('http://127.0.0.1:' + address.port, storeDirectory);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(root, { recursive: true, force: true });
  }
}

function auth(token = TOKEN) {
  return { Authorization: 'Bearer ' + token };
}

async function makeJob(storeDirectory, product) {
  return createJob({
    storeDirectory,
    product,
    version: '1.0',
    buildIdentity: 'a'.repeat(64),
  });
}

test('API refuses missing, short and non-URL-safe tokens', async () => {
  await assert.rejects(startForgeApiServer({ storeDirectory: './jobs', token: '', port: 0 }), /32 to 512 URL-safe/);
  await assert.rejects(startForgeApiServer({ storeDirectory: './jobs', token: 'short', port: 0 }), /32 to 512 URL-safe/);
  await assert.rejects(startForgeApiServer({ storeDirectory: './jobs', token: 'x'.repeat(32) + ' ', port: 0 }), /32 to 512 URL-safe/);
});

test('API requires bearer authentication and returns a bounded paginated job list', async () => {
  await withApi(async (base, storeDirectory) => {
    await makeJob(storeDirectory, 'zlib');
    await makeJob(storeDirectory, 'jemalloc');
    await makeJob(storeDirectory, 'openssl');

    const missing = await fetch(base + '/v1/jobs');
    assert.equal(missing.status, 401);
    const wrong = await fetch(base + '/v1/jobs', { headers: auth('b'.repeat(TOKEN.length)) });
    assert.equal(wrong.status, 401);

    const response = await fetch(base + '/v1/jobs?limit=2&offset=1', { headers: auth() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const payload = await response.json();
    assert.equal(payload.pagination.total, 3);
    assert.equal(payload.pagination.limit, 2);
    assert.equal(payload.pagination.offset, 1);
    assert.equal(payload.jobs.length, 2);
    assert.ok(payload.jobs.every((job) => ['zlib', 'jemalloc', 'openssl'].includes(job.product)));
  });
});

test('API job detail returns the validated record and bounded structured progress history', async () => {
  await withApi(async (base, storeDirectory) => {
    const job = await makeJob(storeDirectory, 'zlib');
    await transitionJob({ storeDirectory, jobId: job.id, expectedState: 'queued', nextState: 'preparing' });
    await transitionJob({ storeDirectory, jobId: job.id, expectedState: 'preparing', nextState: 'running' });
    await recordJobProgress({ storeDirectory, jobId: job.id, stage: 'buildkit_build', action: 'started' });
    const response = await fetch(base + '/v1/jobs/' + job.id, { headers: auth() });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.job.id, job.id);
    assert.equal(payload.job.events.at(-1).type, 'progress');
    assert.equal(payload.job.events.at(-1).stage, 'buildkit_build');
    assert.equal(payload.job.events.at(-1).action, 'started');

    const missing = await fetch(base + '/v1/jobs/00000000-0000-4000-8000-000000000001', { headers: auth() });
    assert.equal(missing.status, 404);
    const invalid = await fetch(base + '/v1/jobs/not-a-uuid', { headers: auth() });
    assert.equal(invalid.status, 400);
  });
});


test('API cancellation uses the active same-host scheduler and reports the persisted terminal state', async () => {
  await withApi(async (base, storeDirectory) => {
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    const scheduler = createJobScheduler({
      storeDirectory,
      runJob: async (job, { signal }) => {
        signalStarted();
        await new Promise((resolve, reject) => {
          if (signal.aborted) {
            reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
          }, { once: true });
        });
        return { manifest_digest: 'sha256:' + 'b'.repeat(64) };
      },
    });
    try {
      const job = await scheduler.submit({
        product: 'zlib',
        version: '1.0',
        buildIdentity: 'a'.repeat(64),
      });
      await started;
      const response = await fetch(base + '/v1/jobs/' + job.id + '/cancel', {
        method: 'POST',
        headers: auth(),
      });
      assert.equal(response.status, 202);
      const payload = await response.json();
      assert.equal(payload.cancellation.status, 'requested');
      assert.equal(payload.cancellation.job_id, job.id);
      await scheduler.waitForIdle();
      assert.equal((await getJob({ storeDirectory, jobId: job.id })).state, 'cancelled');
    } finally {
      await scheduler.shutdown();
    }
  });
});

test('API cancellation is idempotent for a pending request and rejects missing writer scope', async () => {
  await withApi(async (base, storeDirectory) => {
    const job = await createJob({
      storeDirectory, product: 'zlib', version: '1.0', buildIdentity: 'a'.repeat(64),
    });
    const unavailable = await fetch(base + '/v1/jobs/' + job.id + '/cancel', {
      method: 'POST', headers: auth(),
    });
    assert.equal(unavailable.status, 409);
    assert.equal((await unavailable.json()).error.code, 'CONFLICT');

    const writer = await acquireJobStoreLock({ storeDirectory });
    try {
      const first = await fetch(base + '/v1/jobs/' + job.id + '/cancel', {
        method: 'POST', headers: auth(),
      });
      const second = await fetch(base + '/v1/jobs/' + job.id + '/cancel', {
        method: 'POST', headers: auth(),
      });
      assert.equal(first.status, 202);
      assert.equal((await first.json()).cancellation.status, 'requested');
      assert.equal(second.status, 200);
      assert.equal((await second.json()).cancellation.status, 'already_requested');
    } finally {
      await writer.release();
    }
  });
});

test('API cancellation requires an authenticated body-free POST to a valid job route', async () => {
  await withApi(async (base) => {
    const id = '00000000-0000-4000-8000-000000000001';
    const unauthenticated = await fetch(base + '/v1/jobs/' + id + '/cancel', { method: 'POST' });
    assert.equal(unauthenticated.status, 401);

    const get = await fetch(base + '/v1/jobs/' + id + '/cancel', { headers: auth() });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');

    const withBody = await fetch(base + '/v1/jobs/' + id + '/cancel', {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(withBody.status, 400);

    const query = await fetch(base + '/v1/jobs/' + id + '/cancel?force=true', {
      method: 'POST', headers: auth(),
    });
    assert.equal(query.status, 400);
  });
});

test('API rejects unsupported query parameters, invalid pagination and non-GET methods', async () => {
  await withApi(async (base) => {
    for (const path of ['/v1/jobs?unknown=1', '/v1/jobs?limit=0', '/v1/jobs?limit=101', '/v1/jobs?offset=-1']) {
      const response = await fetch(base + path, { headers: auth() });
      assert.equal(response.status, 400, path);
    }
    const method = await fetch(base + '/v1/jobs', { method: 'POST', headers: auth() });
    assert.equal(method.status, 405);
    assert.equal(method.headers.get('allow'), 'GET');
    const unknown = await fetch(base + '/v1/not-a-route', { headers: auth() });
    assert.equal(unknown.status, 404);
  });
});
