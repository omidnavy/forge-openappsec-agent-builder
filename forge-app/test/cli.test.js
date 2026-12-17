import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { createJob, getJob, recordJobProgress, transitionJob } from '../src/job-store.js';
import { createJobScheduler } from '../src/job-scheduler.js';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(appRoot, 'src', 'cli.js');

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: resolve(appRoot, '..'),
    encoding: 'utf8',
  });
}

async function currentLockScope() {
  const [pid_namespace, boot_id] = await Promise.all([
    readlink('/proc/self/ns/pid'),
    readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((value) => value.trim()),
  ]);
  return { pid_namespace, boot_id };
}

test('prints help without requiring a product catalogue migration', () => {
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Forge — System Atlas Factory build engine/);
  assert.match(result.stdout, /doctor/);
  assert.match(result.stdout, /profiles/);
  assert.match(result.stdout, /cpu-probe/);
  assert.match(result.stdout, /serve --store/);
  assert.match(result.stdout, /generate/);
  assert.match(result.stdout, /image --context/);
  assert.match(result.stdout, /Podman default; --engine buildx selects Docker Buildx/);
  assert.match(result.stdout, /--oci-archive FILE/);
  assert.match(result.stdout, /render/);
  assert.match(result.stdout, /build/);
});

test('serve requires an API token before opening the loopback listener', () => {
  const result = spawnSync(process.execPath, [cli, 'serve', '--store', './forge-output/jobs'], {
    cwd: resolve(appRoot, '..'),
    encoding: 'utf8',
    env: { ...process.env, FORGE_API_TOKEN: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FORGE_API_TOKEN/);
  assert.doesNotMatch(result.stdout, /listening at/);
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
  assert.match(result.stdout, /Forge product catalogue: \d+ products/);
  assert.match(result.stdout, /Manifest-backed: \d+ \| Legacy: \d+ \| Invalid: 0/);
  assert.match(result.stdout, /VALID   zlib-shared/);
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

test('image command requires a generated context and image tag', () => {
  const result = run('image');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required image option: --context/);
});

test('image command recognizes the OCI archive option', () => {
  const result = run('image', '--oci-archive', './dist/reference.oci.tar');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required image option: --context/);
  assert.doesNotMatch(result.stderr, /Unknown image option/);
});

test('generate command requires an output directory', () => {
  const result = run('generate');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required generate option: --output/);
});

test('generate creates every valid reference in its own output directory when product is omitted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-generate-all-'));
  const productsRoot = join(root, 'products');
  const output = join(root, 'generated');
  try {
    for (const product of ['alpha', 'beta']) {
      const productRoot = join(productsRoot, product);
      await mkdir(productRoot, { recursive: true });
      await writeFile(join(productRoot, 'Containerfile'), 'FROM scratch\n');
    }
    await mkdir(join(productsRoot, 'not-a-reference'), { recursive: true });
    const invalidProduct = join(productsRoot, 'invalid-manifest');
    await mkdir(invalidProduct, { recursive: true });
    await writeFile(join(invalidProduct, 'Containerfile'), 'FROM scratch\n');
    await writeFile(join(invalidProduct, 'product.json'), '{}');
    const result = spawnSync(process.execPath, [
      cli,
      'generate',
      '--cpu-profile', 'generic',
      '--output', output,
    ], {
      cwd: resolve(appRoot, '..'),
      encoding: 'utf8',
      env: { ...process.env, FORGE_PRODUCTS_ROOT: productsRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.cpu_profile, 'generic');
    assert.equal(summary.total, 2);
    assert.deepEqual(summary.skipped_invalid, ['invalid-manifest']);
    assert.deepEqual(summary.skipped_without_containerfile, ['not-a-reference']);
    assert.deepEqual(summary.generated.map((item) => item.product), ['alpha', 'beta']);
    for (const product of ['alpha', 'beta']) {
      const containerfile = await readFile(join(output, product, 'Containerfile'), 'utf8');
      assert.equal(containerfile, 'FROM scratch\n');
      const metadata = JSON.parse(await readFile(join(output, product + '.forge-generation.json'), 'utf8'));
      assert.equal(metadata.product, product);
      assert.equal(metadata.cpu_profile, 'generic');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('generate batch refuses output paths inside the source products directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-generate-boundary-'));
  const productsRoot = join(root, 'products');
  const output = join(productsRoot, 'generated');
  try {
    const productRoot = join(productsRoot, 'alpha');
    await mkdir(productRoot, { recursive: true });
    await writeFile(join(productRoot, 'Containerfile'), 'FROM scratch\n');
    const result = spawnSync(process.execPath, [
      cli,
      'generate',
      '--cpu-profile', 'generic',
      '--output', output,
    ], {
      cwd: resolve(appRoot, '..'),
      encoding: 'utf8',
      env: { ...process.env, FORGE_PRODUCTS_ROOT: productsRoot },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must be outside the reference products directory/);
    await assert.rejects(readFile(join(output, 'alpha', 'Containerfile')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('generate creates a profiled copy of an existing legacy product reference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-generate-'));
  const output = join(root, 'openappsec-agent-haswell');
  try {
    const result = run(
      'generate',
      '--product', 'openappsec-agent',
      '--cpu-profile', 'haswell',
      '--output', output,
    );
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.product, 'openappsec-agent');
    assert.equal(summary.cpu_profile, 'haswell');
    const containerfile = await readFile(join(output, 'Containerfile'), 'utf8');
    const buildScript = await readFile(join(output, 'build.sh'), 'utf8');
    assert.match(containerfile, /ARG CPU_TARGET=haswell/);
    assert.match(buildScript, /haswell\) cpu_flags="-march=haswell -mtune=haswell"/);
    assert.match(summary.generated_containerfile_sha256, /^[a-f0-9]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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



test('jobs cancel requests cancellation from the separate active scheduler process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-cancel-'));
  const store = join(root, 'jobs');
  let scheduler;
  try {
    let resolveStarted;
    const started = new Promise((done) => { resolveStarted = done; });
    let observedSignal;
    scheduler = createJobScheduler({
      storeDirectory: store,
      runJob: (_job, { signal }) => new Promise((_resolve, reject) => {
        observedSignal = signal;
        resolveStarted();
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true });
      }),
    });
    const job = await scheduler.submit({
      product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64),
    });
    await started;

    const result = run('jobs', 'cancel', '--store', store, '--id', job.id, '--json');
    assert.equal(result.status, 0, result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.status, 'requested');
    assert.equal(response.job_id, job.id);

    await scheduler.waitForIdle();
    assert.equal(observedSignal.aborted, true);
    assert.equal((await getJob({ storeDirectory: store, jobId: job.id })).state, 'cancelled');
  } finally {
    if (scheduler) await scheduler.shutdown({ cancelPending: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});


test('jobs show renders structured progress events without free-form log text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-progress-'));
  const store = join(root, 'jobs');
  try {
    const job = await createJob({
      storeDirectory: store, product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64),
    });
    await transitionJob({ storeDirectory: store, jobId: job.id, nextState: 'preparing', stage: 'preparing' });
    await transitionJob({ storeDirectory: store, jobId: job.id, nextState: 'running', stage: 'build' });
    await recordJobProgress({ storeDirectory: store, jobId: job.id, stage: 'buildkit_build', action: 'started' });
    const result = run('jobs', 'show', '--store', store, '--id', job.id);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /progress  buildkit_build started/);
    assert.doesNotMatch(result.stdout, /raw process output|password|token=/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('jobs recover marks abandoned nonterminal records interrupted and preserves completed jobs', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-recover-'));
  const store = join(root, 'jobs');
  try {
    const queued = await createJob({ storeDirectory: store, product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64) });
    const running = await createJob({ storeDirectory: store, product: 'jemalloc', version: '5.4.0', buildIdentity: 'b'.repeat(64) });
    await transitionJob({ storeDirectory: store, jobId: running.id, nextState: 'preparing', stage: 'snapshot' });
    await transitionJob({ storeDirectory: store, jobId: running.id, nextState: 'running', stage: 'build' });
    const complete = await createJob({ storeDirectory: store, product: 'zlib', version: '1.4', buildIdentity: 'c'.repeat(64) });
    await transitionJob({ storeDirectory: store, jobId: complete.id, nextState: 'preparing' });
    await transitionJob({ storeDirectory: store, jobId: complete.id, nextState: 'running' });
    await transitionJob({ storeDirectory: store, jobId: complete.id, nextState: 'verifying' });
    await transitionJob({ storeDirectory: store, jobId: complete.id, nextState: 'succeeded', result: { manifest_digest: 'sha256:' + 'd'.repeat(64) } });
    const lockScope = await currentLockScope();
    await writeFile(join(store, '.forge.lock'), JSON.stringify({
      schema_version: 1, pid: 2147483647, hostname: hostname(), ...lockScope,
      token: '11111111-1111-4111-8111-111111111111', started_at: new Date().toISOString(),
    }) + '\n');
    const result = run('jobs', 'recover', '--store', store, '--json');
    assert.equal(result.status, 0, result.stderr);
    const recovered = JSON.parse(result.stdout);
    assert.equal(recovered.status, 'recovered');
    assert.equal(recovered.recovered_count, 2);
    const listed = JSON.parse(run('jobs', 'list', '--store', store, '--json').stdout);
    assert.equal(listed.find((job) => job.id === queued.id).state, 'interrupted');
    assert.equal(listed.find((job) => job.id === running.id).state, 'interrupted');
    assert.equal(listed.find((job) => job.id === complete.id).state, 'succeeded');
    assert.equal(listed.find((job) => job.id === running.id).failure.code, 'FORGE_PROCESS_RESTARTED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('jobs recover refuses to modify a store with a live writer process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-live-lock-'));
  const store = join(root, 'jobs');
  try {
    const job = await createJob({ storeDirectory: store, product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64) });
    await writeFile(join(store, '.forge.lock'), JSON.stringify({
      schema_version: 1, pid: process.pid, hostname: hostname(),
      token: '22222222-2222-4222-8222-222222222222', started_at: new Date().toISOString(),
    }) + '\n');
    const result = run('jobs', 'recover', '--store', store);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /live process/);
    const stillQueued = JSON.parse(run('jobs', 'show', '--store', store, '--id', job.id, '--json').stdout);
    assert.equal(stillQueued.state, 'queued');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('jobs recover refuses stale writer locks with mismatched or unavailable PID namespace and boot identity', { skip: process.platform !== 'linux' }, async () => {
  const scope = await currentLockScope();
  const mismatches = [
    { pid_namespace: scope.pid_namespace === 'pid:[1]' ? 'pid:[2]' : 'pid:[1]' },
    { boot_id: '00000000-0000-0000-0000-000000000000' },
    { pid_namespace: null, boot_id: null },
  ];
  for (const mismatch of mismatches) {
    const root = await mkdtemp(join(tmpdir(), 'forge-cli-lock-scope-'));
    const store = join(root, 'jobs');
    try {
      const job = await createJob({ storeDirectory: store, product: 'zlib', version: '1.4', buildIdentity: 'a'.repeat(64) });
      await writeFile(join(store, '.forge.lock'), JSON.stringify({
        schema_version: 1, pid: 2147483647, hostname: hostname(), ...scope, ...mismatch,
        token: '33333333-3333-4333-8333-333333333333', started_at: new Date().toISOString(),
      }) + '\n');
      const result = run('jobs', 'recover', '--store', store);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /PID namespace or boot identity cannot be verified/);
      const stillQueued = JSON.parse(run('jobs', 'show', '--store', store, '--id', job.id, '--json').stdout);
      assert.equal(stillQueued.state, 'queued');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});


test('image command passes generated reference and named contexts to Buildx', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-image-'));
  const context = join(root, 'generated');
  const runtime = join(root, 'runtime');
  const bin = join(root, 'bin');
  const dockerArgs = join(root, 'docker-args.txt');
  const buildContexts = join(root, 'build-contexts.json');
  try {
    await Promise.all([mkdir(context), mkdir(runtime), mkdir(bin)]);
    await writeFile(join(context, 'Containerfile'), [
      'FROM scratch',
      'COPY --from=runtime /usr/local/lib/ /usr/local/lib/',
      '',
    ].join('\n'));
    await writeFile(buildContexts, JSON.stringify({ runtime }));
    const docker = join(bin, 'docker');
    await writeFile(docker, '#!/bin/sh\nprintf "%s\n" "$@" > "$FORGE_DOCKER_ARGS"\n');
    await chmod(docker, 0o755);

    const result = spawnSync(process.execPath, [
      cli,
      'image',
      '--context', context,
      '--tag', 'local/forge/apisix:test',
      '--engine', 'buildx',
      '--platform', 'linux/amd64',
      '--build-contexts', buildContexts,
      '--build-arg', 'BUILD_JOBS=4',
      '--build-arg', 'DEBIAN_SNAPSHOT=20261209T000000Z',
    ], {
      cwd: resolve(appRoot, '..'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        FORGE_DOCKER_ARGS: dockerArgs,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.status, 'built');
    assert.deepEqual(summary.required_build_contexts, ['runtime']);
    const args = (await readFile(dockerArgs, 'utf8')).trim().split('\n');
    assert.equal(args[0], 'buildx');
    assert.equal(args[1], 'build');
    assert.ok(args.includes('--platform'));
    assert.ok(args.includes('linux/amd64'));
    assert.ok(args.includes('--build-context'));
    assert.ok(args.includes('runtime=' + runtime));
    assert.ok(args.includes('--build-arg'));
    assert.ok(args.includes('BUILD_JOBS=4'));
    assert.ok(args.includes('DEBIAN_SNAPSHOT=20261209T000000Z'));
    assert.equal(args.filter(value => value === '--build-arg').length, 2);
    assert.ok(args.includes('--load'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('image command defaults to Podman', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-podman-image-'));
  const context = join(root, 'generated');
  const bin = join(root, 'bin');
  const podmanArgs = join(root, 'podman-args.txt');
  try {
    await Promise.all([mkdir(context), mkdir(bin)]);
    await writeFile(join(context, 'Containerfile'), 'FROM scratch\n');
    const podman = join(bin, 'podman');
    await writeFile(podman, '#!/bin/sh\nprintf "%s\\n" "$@" > "$FORGE_PODMAN_ARGS"\n');
    await chmod(podman, 0o755);
    const result = spawnSync(process.execPath, [
      cli, 'image', '--context', context, '--tag', 'local/forge/demo:generic',
    ], {
      cwd: resolve(appRoot, '..'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        FORGE_PODMAN_ARGS: podmanArgs,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.engine, 'podman');
    assert.equal(summary.command, 'podman');
    const args = (await readFile(podmanArgs, 'utf8')).trim().split('\n');
    assert.equal(args[0], 'build');
    assert.ok(args.includes('--format'));
    assert.ok(args.includes('oci'));
    assert.ok(args.includes('--tag'));
    assert.ok(args.includes('local/forge/demo:generic'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
