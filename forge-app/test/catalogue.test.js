import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProductCatalogue, validateManifest } from '../src/catalogue.js';

const validProduct = {
  schema_version: 1,
  id: 'demo',
  name: 'Demo Product',
  artifact_kinds: ['oci-image'],
  default_version: '1.2.3',
  supported_platforms: ['linux/amd64'],
};
const validRecipe = {
  schema_version: 1,
  upstream_version: '1.2.3',
  recipe_revision: 1,
  source: { kind: 'git', url: 'https://example.invalid/demo.git', revision: '0123456789abcdef' },
  artifact: { kind: 'oci-image' },
};

test('validates product and recipe manifest structures', () => {
  assert.equal(validateManifest(validProduct, 'product').valid, true);
  assert.equal(validateManifest(validRecipe, 'recipe').valid, true);
});

test('rejects invalid formats, unknown fields, and empty arrays', () => {
  const result = validateManifest({ ...validProduct, id: 'Bad ID', surprise: true, artifact_kinds: [] }, 'product');
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('unknown property')));
  assert.ok(result.errors.some((error) => error.includes('invalid format')));
  assert.ok(result.errors.some((error) => error.includes('at least 1')));
});

test('catalogue reports legacy products without forcing migration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    await mkdir(join(root, 'legacy'));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.total, 1);
    assert.equal(catalogue.legacyCount, 1);
    assert.equal(catalogue.products[0].status, 'legacy');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('catalogue validates manifests and confirms the default version exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '1.2.3');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    await writeFile(join(versionDir, 'recipe.json'), JSON.stringify(validRecipe));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'valid');
    assert.equal(catalogue.products[0].manifest.id, 'demo');
    assert.equal(catalogue.products[0].versions[0].status, 'valid');
    assert.equal(catalogue.invalidCount, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('catalogue reports malformed recipe JSON', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const defaultVersionDir = join(root, 'demo', 'versions', '1.2.3');
    const malformedVersionDir = join(root, 'demo', 'versions', '9.9.9');
    await mkdir(defaultVersionDir, { recursive: true });
    await mkdir(malformedVersionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    await writeFile(join(defaultVersionDir, 'recipe.json'), JSON.stringify(validRecipe));
    await writeFile(join(malformedVersionDir, 'recipe.json'), '{ broken');
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'valid');
    const malformedRecipe = catalogue.products[0].versions.find((version) => version.version === '9.9.9');
    assert.equal(malformedRecipe.status, 'invalid');
    assert.match(malformedRecipe.errors[0], /JSON parse error/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('catalogue rejects a default version whose recipe is absent or invalid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    await mkdir(join(root, 'demo', 'versions', '1.2.3'), { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'invalid');
    assert.match(catalogue.products[0].errors.join(' '), /does not have a valid recipe/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('catalogue rejects a recipe artifact kind not declared by its product', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '1.2.3');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    await writeFile(join(versionDir, 'recipe.json'), JSON.stringify({ ...validRecipe, artifact: { kind: 'host-bundle' } }));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].versions[0].status, 'invalid');
    assert.match(catalogue.products[0].versions[0].errors.join(' '), /not declared by product.json/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects missing required manifest fields', () => {
  const { default_version, ...incomplete } = validProduct;
  const result = validateManifest(incomplete, 'product');
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('$.default_version: is required')));
});

test('rejects a recipe whose upstream version differs from its version directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '9.9.9');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    await writeFile(join(versionDir, 'recipe.json'), JSON.stringify(validRecipe));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].versions[0].status, 'invalid');
    assert.match(catalogue.products[0].versions[0].errors.join(' '), /must match version directory/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects incorrect field types', () => {
  const result = validateManifest({ ...validProduct, name: 42 }, 'product');
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('$.name: must be a string')));
});

test('catalogue refuses a symlinked versions directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  const outside = await mkdtemp(join(tmpdir(), 'forge-outside-'));
  try {
    await mkdir(join(root, 'demo'), { recursive: true });
    await mkdir(join(outside, '1.2.3'), { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    await writeFile(join(outside, '1.2.3', 'recipe.json'), JSON.stringify(validRecipe));
    const { symlink } = await import('node:fs/promises');
    await symlink(outside, join(root, 'demo', 'versions'), 'dir');
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'invalid');
    assert.match(catalogue.products[0].errors.join(' '), /not a symlink/);
    assert.equal(catalogue.products[0].versions.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('catalogue refuses a symlinked recipe manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  const outside = await mkdtemp(join(tmpdir(), 'forge-outside-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '1.2.3');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify(validProduct));
    const externalRecipe = join(outside, 'recipe.json');
    await writeFile(externalRecipe, JSON.stringify(validRecipe));
    const { symlink } = await import('node:fs/promises');
    await symlink(externalRecipe, join(versionDir, 'recipe.json'));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].versions[0].status, 'invalid');
    assert.match(catalogue.products[0].versions[0].errors.join(' '), /non-symlink file/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('catalogue reports a symlinked product manifest as invalid, not legacy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  const outside = await mkdtemp(join(tmpdir(), 'forge-outside-'));
  try {
    const productDir = join(root, 'demo');
    await mkdir(productDir);
    const externalManifest = join(outside, 'product.json');
    await writeFile(externalManifest, JSON.stringify(validProduct));
    const { symlink } = await import('node:fs/promises');
    await symlink(externalManifest, join(productDir, 'product.json'));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'invalid');
    assert.match(catalogue.products[0].errors.join(' '), /non-symlink file/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('repository catalogue recognizes the first real provider manifests', async () => {
  const catalogue = await loadProductCatalogue();
  assert.equal(catalogue.total, 27);
  assert.equal(catalogue.manifestCount, 3);
  assert.equal(catalogue.legacyCount, 24);
  assert.equal(catalogue.invalidCount, 0);
  const product = catalogue.products.find((item) => item.id === 'zlib-shared');
  assert.equal(product.status, 'valid');
  assert.equal(product.manifest.id, 'zlib-shared');
  assert.equal(product.versions[0].version, '1.4');
  assert.equal(product.versions[0].status, 'valid');
  assert.deepEqual(product.versions[0].data.dependencies, []);
  assert.deepEqual(product.versions[0].data.artifact.interfaces.provides[0], {
    kind: 'c-library', name: 'zlib', version: '1.4', abi: '1',
    linkages: ['shared'], headers: ['zlib.h'],
    libraries: [{ name: 'z', linkage: 'shared', soname: 'libz.so.1' }],
  });
  const allocator = catalogue.products.find((item) => item.id === 'jemalloc');
  assert.equal(allocator.status, 'valid');
  assert.equal(allocator.versions[0].version, '5.4.0');
  assert.equal(allocator.versions[0].status, 'valid');
  assert.deepEqual(allocator.versions[0].data.dependencies, []);
  assert.deepEqual(allocator.versions[0].data.artifact.interfaces.provides[0], {
    kind: 'c-library', name: 'jemalloc', version: '5.4.0', abi: '2',
    linkages: ['shared'], headers: ['jemalloc/jemalloc.h'],
    libraries: [{ name: 'jemalloc', linkage: 'shared', soname: 'libjemalloc.so.2' }],
  });
  const brotli = catalogue.products.find((item) => item.id === 'brotli-shared');
  assert.equal(brotli.status, 'valid');
  assert.equal(brotli.manifest.id, 'brotli-shared');
  assert.equal(brotli.versions[0].version, '1.2.1');
  assert.equal(brotli.versions[0].status, 'valid');
  assert.deepEqual(brotli.versions[0].data.dependencies, []);
  assert.deepEqual(brotli.versions[0].data.build_context.build_arguments, {
    toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' },
  });
  assert.deepEqual(brotli.versions[0].data.artifact.interfaces.provides[0], {
    kind: 'c-library', name: 'brotli', version: '1.2.1', abi: '1',
    linkages: ['shared'],
    headers: ['brotli/decode.h', 'brotli/encode.h', 'brotli/types.h'],
    libraries: [
      { name: 'brotlicommon', linkage: 'shared', soname: 'libbrotlicommon.so.1' },
      { name: 'brotlidec', linkage: 'shared', soname: 'libbrotlidec.so.1' },
      { name: 'brotlienc', linkage: 'shared', soname: 'libbrotlienc.so.1' },
    ],
  });
});

test('catalogue rejects recipe platforms and CPU profiles not declared by the product', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '1.2.3');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify({ ...validProduct, cpu_profiles: ['generic'] }));
    await writeFile(join(versionDir, 'recipe.json'), JSON.stringify({ ...validRecipe, cpu_profiles: ['x86-64-v3'], artifact: { kind: 'oci-image', platforms: ['linux/arm64'] } }));
    const catalogue = await loadProductCatalogue(root);
    const recipe = catalogue.products[0].versions[0];
    assert.equal(recipe.status, 'invalid');
    assert.match(recipe.errors.join(' '), /unsupported by product.json/);
    assert.equal(recipe.errors.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('catalogue rejects product manifests that name unknown central CPU profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalogue-'));
  try {
    const versionDir = join(root, 'demo', 'versions', '1.2.3');
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(root, 'demo', 'product.json'), JSON.stringify({ ...validProduct, cpu_profiles: ['native'] }));
    await writeFile(join(versionDir, 'recipe.json'), JSON.stringify(validRecipe));
    const catalogue = await loadProductCatalogue(root);
    assert.equal(catalogue.products[0].status, 'invalid');
    assert.match(catalogue.products[0].errors.join(' '), /unknown CPU profile.*native/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
