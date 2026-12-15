import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuildContextSnapshot, inspectBuildContext } from '../src/containerfile-generator.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-context-'));
  const productRoot = join(root, 'product');
  await mkdir(join(productRoot, 'sources'), { recursive: true });
  await writeFile(join(productRoot, 'Containerfile'), 'FROM scratch\nCOPY source.lock /source.lock\n');
  await writeFile(join(productRoot, 'source.lock'), '{"version":"1.0"}\n');
  await writeFile(join(productRoot, 'sources', 'archive.tar'), Buffer.from([0, 1, 2, 255]));
  const recipe = {
    upstream_version: '1.0',
    recipe_revision: 2,
    build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile', 'source.lock', 'sources'] },
  };
  return { root, productRoot, recipe, productId: 'demo' };
}

test('creates a deterministic byte-preserving build context snapshot', async () => {
  const data = await fixture();
  try {
    const first = await createBuildContextSnapshot({ ...data, outputDirectory: join(data.root, 'out-a') });
    const second = await createBuildContextSnapshot({ ...data, outputDirectory: join(data.root, 'out-b') });
    assert.equal(first.context_digest, second.context_digest);
    assert.equal(first.product, 'demo');
    assert.equal(first.containerfile_sha256, second.containerfile_sha256);
    assert.deepEqual(first.files, second.files);
    assert.equal(await readFile(join(data.root, 'out-a', 'Containerfile'), 'utf8'), 'FROM scratch\nCOPY source.lock /source.lock\n');
    assert.deepEqual(await readFile(join(data.root, 'out-a', 'sources', 'archive.tar')), Buffer.from([0, 1, 2, 255]));
    const generated = JSON.parse(await readFile(join(data.root, 'out-a', 'forge-build-context.json'), 'utf8'));
    assert.equal(generated.context_digest, first.context_digest);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('context digest changes when an included file changes', async () => {
  const data = await fixture();
  try {
    const first = await createBuildContextSnapshot({ ...data, outputDirectory: join(data.root, 'out-a') });
    await writeFile(join(data.productRoot, 'source.lock'), '{"version":"1.1"}\n');
    const second = await createBuildContextSnapshot({ ...data, outputDirectory: join(data.root, 'out-b') });
    assert.notEqual(first.context_digest, second.context_digest);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects symlinks anywhere in the declared context', async () => {
  const data = await fixture();
  try {
    await symlink(join(data.productRoot, 'source.lock'), join(data.productRoot, 'sources', 'linked-file'));
    await assert.rejects(
      createBuildContextSnapshot({ ...data, outputDirectory: join(data.root, 'out') }),
      /symlink/,
    );
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects traversal paths and requires the Containerfile in the include list', async () => {
  const data = await fixture();
  try {
    const unsafe = { ...data.recipe, build_context: { ...data.recipe.build_context, include: ['../outside'] } };
    await assert.rejects(createBuildContextSnapshot({ ...data, recipe: unsafe, outputDirectory: join(data.root, 'out-a') }), /unsafe path/);
    const missing = { ...data.recipe, build_context: { ...data.recipe.build_context, include: ['source.lock'] } };
    await assert.rejects(createBuildContextSnapshot({ ...data, recipe: missing, outputDirectory: join(data.root, 'out-b') }), /must include the declared Containerfile/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('refuses to write into the source tree or overwrite an existing output', async () => {
  const data = await fixture();
  try {
    await assert.rejects(
      createBuildContextSnapshot({ ...data, outputDirectory: join(data.productRoot, 'generated') }),
      /outside the source product directory/,
    );
    const output = join(data.root, 'out');
    await mkdir(output);
    await assert.rejects(createBuildContextSnapshot({ ...data, outputDirectory: output }), /EEXIST/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('requires explicit build-context metadata', async () => {
  const data = await fixture();
  try {
    await assert.rejects(
      createBuildContextSnapshot({ ...data, recipe: { upstream_version: '1.0' }, outputDirectory: join(data.root, 'out') }),
      /does not declare build_context/,
    );
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('inspects build-context digest without writing a snapshot', async () => {
  const data = await fixture();
  try {
    const inspected = await inspectBuildContext(data);
    assert.match(inspected.context_digest, /^[a-f0-9]{64}$/);
    assert.match(inspected.containerfile_sha256, /^[a-f0-9]{64}$/);
    assert.equal(inspected.product, 'demo');
    assert.equal(inspected.files.length, 3);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});
