#!/usr/bin/env node

import { readFile, mkdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY_ROOT = resolve(APP_ROOT, '..');
const required = ['FORGE_REPRO_FIRST_ZLIB', 'FORGE_REPRO_FIRST_JEMALLOC', 'FORGE_REPRO_OUTPUT', 'FORGE_REPRO_BUILDER', 'FORGE_COMPILER_VERSION'];
for (const name of required) {
  if (!process.env[name]) throw new Error('Missing required environment variable: ' + name);
}

const products = ['zlib-shared', 'jemalloc'];
async function readFirstBuild(path, product) {
  const result = JSON.parse(await readFile(resolve(path), 'utf8'));
  if (result.status !== 'built' || !Array.isArray(result.build_order)) {
    throw new Error('First provider build result is not a successful structured Forge build for ' + product);
  }
  const item = result.build_order.find((entry) => entry.product === product);
  if (!item) throw new Error('First build result is missing ' + product);
  return item;
}
const firstByProduct = new Map([
  ['zlib-shared', await readFirstBuild(process.env.FORGE_REPRO_FIRST_ZLIB, 'zlib-shared')],
  ['jemalloc', await readFirstBuild(process.env.FORGE_REPRO_FIRST_JEMALLOC, 'jemalloc')],
]);
const outputRoot = resolve(process.env.FORGE_REPRO_OUTPUT);
await mkdir(outputRoot, { recursive: true });

function fail(product, field, before, after) {
  throw new Error('Reproducibility mismatch for ' + product + ' (' + field + '): first=' + JSON.stringify(before) + ', second=' + JSON.stringify(after));
}
async function compare(product, firstArtifact, secondArtifact) {
  const a = firstArtifact.artifact;
  const b = secondArtifact.artifact;
  for (const field of ['manifest_digest', 'layout_digest', 'archive_sha256']) {
    if (a.layout?.[field] !== b.layout?.[field]) fail(product, field, a.layout?.[field], b.layout?.[field]);
  }
  if (!a.artifact_manifest?.path || !b.artifact_manifest?.path) {
    throw new Error('Artifact manifest file path is missing for ' + product);
  }
  const firstManifest = JSON.parse(await readFile(a.artifact_manifest.path, 'utf8'));
  const secondManifest = JSON.parse(await readFile(b.artifact_manifest.path, 'utf8'));
  const normalizeBuilder = (manifest) => ({
    ...manifest,
    build: { ...manifest.build, builder: null },
  });
  if (JSON.stringify(normalizeBuilder(firstManifest)) !== JSON.stringify(normalizeBuilder(secondManifest))) {
    fail(product, 'artifact_manifest_content_excluding_builder_identity', normalizeBuilder(firstManifest), normalizeBuilder(secondManifest));
  }
  if (JSON.stringify(a.producer_toolchain) !== JSON.stringify(b.producer_toolchain)) {
    fail(product, 'producer_toolchain', a.producer_toolchain, b.producer_toolchain);
  }
  if (a.build_identity !== b.build_identity || a.planned_build_identity !== b.planned_build_identity) {
    fail(product, 'build_identity', [a.build_identity, a.planned_build_identity], [b.build_identity, b.planned_build_identity]);
  }
}

const comparisons = [];
for (const product of products) {
  const original = firstByProduct.get(product);
  if (!original?.artifact?.layout || !original.artifact.artifact_manifest) {
    throw new Error('First build result is missing OCI or artifact-manifest evidence for ' + product);
  }
  const output = join(outputRoot, product);
  const args = [
    join(APP_ROOT, 'src', 'cli.js'), 'build',
    '--product', product,
    '--platform', 'linux/amd64',
    '--cpu-profile', 'generic',
    '--toolchain', 'gcc',
    '--compiler-version', process.env.FORGE_COMPILER_VERSION,
    '--compiler-report', resolve('compiler-capabilities.json'),
    '--driver', 'buildx',
    '--builder', process.env.FORGE_REPRO_BUILDER,
    '--output', output,
    '--execute',
  ];
  const child = spawnSync(process.execPath, args, {
    cwd: REPOSITORY_ROOT,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (child.status !== 0) {
    process.stderr.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
    throw new Error('Independent second build failed for ' + product + ' with status ' + child.status);
  }
  let second;
  try { second = JSON.parse(child.stdout); }
  catch { throw new Error('Second build did not return valid structured JSON for ' + product); }
  const secondArtifact = second.build_order?.find((item) => item.product === product);
  if (second.status !== 'built' || !secondArtifact) throw new Error('Second build result is incomplete for ' + product);
  await compare(product, original, secondArtifact);
  comparisons.push({
    product,
    version: original.upstream_version,
    manifest_digest: original.artifact.layout.manifest_digest,
    layout_digest: original.artifact.layout.layout_digest,
    archive_sha256: original.artifact.layout.archive_sha256,
    first_artifact_manifest_sha256: original.artifact.artifact_manifest.sha256,
    second_artifact_manifest_sha256: secondArtifact.artifact.artifact_manifest.sha256,
    artifact_manifest_equal_except_builder_identity: true,
    producer_toolchain: original.artifact.producer_toolchain,
    independent_build_match: true,
  });
}

process.stdout.write(JSON.stringify({
  status: 'reproducible',
  method: 'second BuildKit build using a fresh builder with an empty build cache',
  artifact_manifest_comparison: 'all fields must match except build.builder, which records the intentionally different builder names',
  comparisons,
}, null, 2) + '\n');
