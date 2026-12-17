import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createJob, transitionJob } from '../src/job-store.js';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(appRoot, 'src', 'cli.js');

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: resolve(appRoot, '..'),
    encoding: 'utf8',
  });
}

test('prints help without requiring a product catalogue migration', () => {
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Forge — System Atlas Factory build engine/);
  assert.match(result.stdout, /doctor/);
  assert.match(result.stdout, /profiles/);
  assert.match(result.stdout, /cpu-probe/);
  assert.match(result.stdout, /render/);
  assert.match(result.stdout, /build/);
});

test('prints the application version', () => {
  const result = run('--version');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '0.1.0');
});

test('rejects unknown commands', () => {
  const result = run('not-a-command');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown command/);
});

test('doctor recognizes the existing reference corpus', () => {
  const result = run('doctor');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS  Forge reference catalogue/);
  assert.match(result.stdout, /BuildKit OCI dependency handoff/);
});

test('catalogue command lists manifest-backed and legacy products', () => {
  const result = run('catalogue');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Forge product catalogue: 23 products/);
  assert.match(result.stdout, /Manifest-backed: 2 \| Legacy: 21 \| Invalid: 0/);
});

test('profiles command lists the supported x86-64 optimization levels', () => {
  const result = run('profiles');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /generic/);
  assert.match(result.stdout, /x86-64-v2/);
  assert.match(result.stdout, /x86-64-v3/);
  assert.match(result.stdout, /x86-64-v4/);
});

test('profiles command emits machine-readable JSON', () => {
  const result = run('profiles', '--json');
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.architecture, 'x86_64');
  assert.equal(parsed.profiles.length, 34);
  assert.equal(parsed.profiles.filter((profile) => profile.vendor === 'intel').length, 21);
  assert.equal(parsed.profiles.filter((profile) => profile.vendor === 'amd').length, 9);
});

test('render command requires explicit product and compiler evidence', () => {
  const result = run('render');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required option: --product/);
});

test('build command requires explicit product and compiler inputs', () => {
  const result = run('build');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required option: --product/);
});


test('build command validates bounded execution concurrency before reading compiler evidence', () => {
  const result = run(
    'build',
    '--product', 'zlib-shared',
    '--platform', 'linux/amd64',
    '--toolchain', 'gcc',
    '--compiler-version', 'gcc test',
    '--compiler-report', 'unused-compiler-report.json',
    '--output', 'unused-output',
    '--concurrency', '65',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--concurrency must be an integer from 1 to 64/);
});

test('build command requires explicit execution when a custom job store is supplied', () => {
  const result = run(
    'build',
    '--product', 'zlib-shared',
    '--platform', 'linux/amd64',
    '--toolchain', 'gcc',
    '--compiler-version', 'gcc test',
    '--compiler-report', 'unused-compiler-report.json',
    '--output', 'unused-output',
    '--job-store', 'custom-jobs',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--job-store requires --execute/);
});


test('jobs list and show expose durable records through read-only JSON commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-jobs-'));
  const store = join(root, 'jobs');
  try {
    const first = await createJob({
      storeDirectory: store,
      product: 'zlib',
      version: '1.4',
      buildIdentity: 'a'.repeat(64),
    });
    const second = await createJob({
      storeDirectory: store,
      product: 'jemalloc',
      version: '5.4.0',
      buildIdentity: 'b'.repeat(64),
    });
    await transitionJob({
      storeDirectory: store,
      jobId: second.id,
      nextState: 'preparing',
      stage: 'preparing',
    });
    await transitionJob({
      storeDirectory: store,
      jobId: second.id,
      nextState: 'failed',
      stage: 'preparing',
      failure: { code: 'BUILD_PREPARATION_FAILED', stage: 'preparing' },
    });

    const listed = run('jobs', 'list', '--store', store, '--json');
    assert.equal(listed.status, 0, listed.stderr);
    const jobs = JSON.parse(listed.stdout);
    assert.deepEqual(jobs.map((job) => job.id), [first.id, second.id]);
    assert.deepEqual(jobs.map((job) => job.state), ['queued', 'failed']);

    const shown = run('jobs', 'show', '--store', store, '--id', second.id, '--json');
    assert.equal(shown.status, 0, shown.stderr);
    const job = JSON.parse(shown.stdout);
    assert.equal(job.id, second.id);
    assert.equal(job.failure.code, 'BUILD_PREPARATION_FAILED');
    assert.equal(job.events.at(-1).to, 'failed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('jobs commands require an explicit store and valid job action', () => {
  const missingStore = run('jobs', 'list');
  assert.equal(missingStore.status, 1);
  assert.match(missingStore.stderr, /Missing required option: --store/);
  const unknown = run('jobs', 'remove', '--store', 'unused');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Usage: forge jobs/);
});
