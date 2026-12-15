import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchainTarget } from '../src/cpu-profiles.js';
import { createBuildContextSnapshot, inspectBuildContext, renderBuildArguments } from '../src/containerfile-generator.js';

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
    assert.deepEqual(inspected.declared_build_args, []);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('renders only declared ARG mappings and leaves the source Containerfile unchanged', async () => {
  const data = await fixture();
  try {
    const original = ['ARG CPU_TARGET=generic', 'ARG CPU_CFLAGS=', 'FROM scratch', ''].join(String.fromCharCode(10));
    await writeFile(join(data.productRoot, 'Containerfile'), original);
    const recipe = { ...data.recipe, build_context: { ...data.recipe.build_context, build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } } };
    const evidence = await inspectBuildContext({ ...data, recipe });
    const result = renderBuildArguments({ recipe, profileId: 'generic', toolchain: 'gcc', compilerArgs: ['-march=x86-64', '-mtune=generic'], compilerTarget: 'x86-64', contextEvidence: evidence });
    assert.deepEqual(result.build_args, { CPU_TARGET: 'generic', CPU_CFLAGS: '-march=x86-64 -mtune=generic' });
    assert.equal(await readFile(join(data.productRoot, 'Containerfile'), 'utf8'), original);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('rejects undeclared ARG mappings and unsupported toolchains', async () => {
  const data = await fixture();
  try {
    await writeFile(join(data.productRoot, 'Containerfile'), ['ARG CPU_TARGET=generic', 'FROM scratch', ''].join(String.fromCharCode(10)));
    const recipe = { ...data.recipe, build_context: { ...data.recipe.build_context, build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } } };
    const evidence = await inspectBuildContext({ ...data, recipe });
    assert.throws(() => renderBuildArguments({ recipe, profileId: 'generic', toolchain: 'gcc', compilerArgs: [], contextEvidence: evidence }), /not declared/);
    assert.throws(() => renderBuildArguments({ recipe, profileId: 'generic', toolchain: 'clang', compilerArgs: [], contextEvidence: evidence }), /does not support toolchain/);
  } finally { await rm(data.root, { recursive: true, force: true }); }
});

test('renders real zlib and jemalloc Containerfile ARG contracts from the repository', async () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const target = resolveToolchainTarget('generic', 'gcc');
  for (const [product, version] of [['zlib-shared', '1.4'], ['jemalloc', '5.4.0']]) {
    const productRoot = resolve(repositoryRoot, 'products', product);
    const recipe = JSON.parse(await readFile(resolve(productRoot, 'versions', version, 'recipe.json'), 'utf8'));
    const evidence = await inspectBuildContext({ productRoot, recipe, productId: product });
    const rendered = renderBuildArguments({ recipe, profileId: 'generic', toolchain: 'gcc', compilerArgs: target.args, compilerTarget: target.target, contextEvidence: evidence });
    assert.equal(rendered.build_args.CPU_TARGET, 'generic');
    if (product === 'jemalloc') assert.equal(rendered.build_args.CPU_CFLAGS, target.args.join(' '));
    else assert.equal(Object.hasOwn(rendered.build_args, 'CPU_CFLAGS'), false);
  }
});
