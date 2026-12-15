#!/usr/bin/env node

import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { inspectOciRootfsFile } from '../src/oci-layer-verifier.js';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY_ROOT = resolve(APP_ROOT, '..');
const requiredEnvironment = [
  'FORGE_PROVIDER_SMOKE_OUTPUT',
  'FORGE_PROVIDER_SMOKE_BUILDER',
  'FORGE_COMPILER_VERSION',
];
for (const name of requiredEnvironment) {
  if (!process.env[name]) throw new Error('Missing required environment variable: ' + name);
}

const productsRoot = await mkdtemp(join(tmpdir(), 'forge-provider-smoke-products-'));
try {
  for (const product of ['zlib-shared', 'jemalloc']) {
    await cp(join(REPOSITORY_ROOT, 'products', product), join(productsRoot, product), { recursive: true, errorOnExist: true });
  }
  await cp(join(APP_ROOT, 'fixtures', 'provider-consumer-smoke'), join(productsRoot, 'forge-provider-consumer-smoke'), { recursive: true, errorOnExist: true });

  const outputDirectory = resolve(process.env.FORGE_PROVIDER_SMOKE_OUTPUT);
  const args = [
    join(APP_ROOT, 'src', 'cli.js'), 'build',
    '--product', 'forge-provider-consumer-smoke',
    '--platform', 'linux/amd64',
    '--cpu-profile', 'generic',
    '--toolchain', 'gcc',
    '--compiler-version', process.env.FORGE_COMPILER_VERSION,
    '--compiler-report', resolve('compiler-capabilities.json'),
    '--driver', 'buildx',
    '--builder', process.env.FORGE_PROVIDER_SMOKE_BUILDER,
    '--output', outputDirectory,
    '--execute',
  ];
  const child = spawnSync(process.execPath, args, {
    cwd: REPOSITORY_ROOT,
    env: { ...process.env, FORGE_PRODUCTS_ROOT: productsRoot },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (child.status !== 0) {
    process.stderr.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
    throw new Error('Forge real-provider consumer build failed with status ' + child.status);
  }

  const marker = child.stdout.lastIndexOf('{\n  "status": "built"');
  if (marker < 0) {
    process.stderr.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
    throw new Error('Forge consumer build completed without its structured build result');
  }
  const result = JSON.parse(child.stdout.slice(marker));
  const expectedOrder = ['jemalloc', 'zlib-shared', 'forge-provider-consumer-smoke'];
  const actualOrder = result.build_order.map((item) => item.product);
  if (JSON.stringify(actualOrder) !== JSON.stringify(expectedOrder)) {
    throw new Error('Unexpected provider consumer build order: ' + JSON.stringify(actualOrder));
  }
  const consumer = result.build_order.at(-1);
  const rootfs = await inspectOciRootfsFile(consumer.artifact.output_file, {
    requiredPaths: ['/opt/forge/provider-consumer-smoke.txt'],
  });
  const invalid = (rootfs.images || []).filter((item) => !item.requirements?.valid);
  if (!rootfs.images?.length || invalid.length) {
    throw new Error('Consumer OCI artifact is missing its successful runtime smoke-test marker: ' + JSON.stringify(invalid));
  }

  process.stdout.write(JSON.stringify({
    status: 'passed',
    build_order: actualOrder,
    consumer: {
      product: consumer.product,
      version: consumer.upstream_version,
      manifest_digest: consumer.artifact.layout.manifest_digest,
      layout_digest: consumer.artifact.layout.layout_digest,
      output_file: consumer.artifact.output_file,
      runtime_smoke_marker: '/opt/forge/provider-consumer-smoke.txt',
      rootfs_verified: true,
    },
  }, null, 2) + '\n');
} finally {
  await rm(productsRoot, { recursive: true, force: true });
}
