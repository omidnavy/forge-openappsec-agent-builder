import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(appRoot, 'src', 'cli.js');

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: resolve(appRoot, '..'),
    encoding: 'utf8',
  });
}

test('help exposes only the reference generation, image and local API workflow', () => {
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /forge generate/);
  assert.match(result.stdout, /forge image/);
  assert.match(result.stdout, /forge serve/);
  assert.match(result.stdout, /Podman default; --engine buildx selects Docker Buildx/);
  assert.doesNotMatch(result.stdout, /forge build |forge plan|forge jobs|cpu-probe|cpu-check/);
});

test('serve requires an API token before opening the loopback listener', () => {
  const root = resolve(appRoot, '..');
  const result = spawnSync(process.execPath, [cli, 'serve', '--workspace', join(root, 'unused-workspace')], {
    cwd: root,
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

test('rejects removed commands instead of leaving dormant command handlers', () => {
  for (const command of ['build', 'plan', 'jobs', 'cpu-probe', 'cpu-check', 'render', 'context']) {
    const result = run(command);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, /Unknown command or arguments/, command);
  }
});

test('doctor recognizes the existing reference corpus', () => {
  const result = run('doctor');
  assert.match(result.stdout, /Forge reference corpus: products\/ found/);
  assert.match(result.stdout, /Node.js >= 26.15.0/);
});

test('catalogue command lists manifest-backed and legacy products', () => {
  const result = run('catalogue');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Forge product catalogue: \d+ products/);
  assert.match(result.stdout, /Manifest-backed: \d+ \| Legacy: \d+ \| Invalid: 0/);
  assert.match(result.stdout, /VALID   zlib-shared/);
});

test('profiles command lists supported x86-64 optimization levels', () => {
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

test('generate single product refuses output paths inside the source products directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-generate-single-boundary-'));
  const productsRoot = join(root, 'products');
  const productRoot = join(productsRoot, 'alpha');
  const output = join(productsRoot, 'alpha-generated');
  try {
    await mkdir(productRoot, { recursive: true });
    await writeFile(join(productRoot, 'Containerfile'), 'FROM scratch\n');
    const result = spawnSync(process.execPath, [
      cli,
      'generate',
      '--product', 'alpha',
      '--cpu-profile', 'generic',
      '--output', output,
    ], {
      cwd: resolve(appRoot, '..'),
      encoding: 'utf8',
      env: { ...process.env, FORGE_PRODUCTS_ROOT: productsRoot },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must be outside the reference products directory/);
    await assert.rejects(readFile(join(output, 'Containerfile')), { code: 'ENOENT' });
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

test('image command passes generated reference, named contexts and repeated build args to Buildx', async () => {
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
    assert.equal(args.filter((value) => value === '--build-arg').length, 2);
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
    await writeFile(podman, '#!/bin/sh\nprintf "%s\n" "$@" > "$FORGE_PODMAN_ARGS"\n');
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
