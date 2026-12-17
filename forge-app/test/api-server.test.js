import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startForgeApiServer } from '../src/api-server.js';
import { createJob, recordJobProgress, transitionJob } from '../src/job-store.js';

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
