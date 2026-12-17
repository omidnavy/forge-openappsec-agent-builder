import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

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
