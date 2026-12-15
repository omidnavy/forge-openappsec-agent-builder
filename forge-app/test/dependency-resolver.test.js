import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDependencyGraph } from '../src/dependency-resolver.js';

function product(id, defaultVersion, recipes, status = 'valid') {
  return {
    id,
    status,
    manifest: { id, default_version: defaultVersion },
    versions: recipes.map((recipe) => ({
      version: recipe.upstream_version,
      status: 'valid',
      data: { recipe_revision: 1, artifact: { kind: 'provider' }, ...recipe },
    })),
  };
}

function catalogue(products) {
  return { products };
}

test('resolves exact pinned dependencies before the requested product', () => {
  const graph = resolveDependencyGraph({
    catalogue: catalogue([
      product('app', '2.0', [{
        upstream_version: '2.0',
        dependencies: [{ product: 'zlib', version: '1.4', role: 'build', linkage: 'shared' }],
      }]),
      product('zlib', '1.4', [{ upstream_version: '1.4', dependencies: [] }]),
    ]),
    product: 'app',
  });
  assert.deepEqual(graph.buildOrder.map((node) => node.product), ['zlib', 'app']);
  assert.equal(graph.root, JSON.stringify(['app', '2.0']));
  assert.deepEqual(graph.edges.map((edge) => ({ role: edge.role, linkage: edge.linkage })), [{ role: 'build', linkage: 'shared' }]);
});

test('deduplicates a shared dependency reached through multiple branches', () => {
  const graph = resolveDependencyGraph({
    catalogue: catalogue([
      product('app', '1', [{
        upstream_version: '1',
        dependencies: [
          { product: 'alpha', version: '1', role: 'build' },
          { product: 'beta', version: '1', role: 'build' },
        ],
      }]),
      product('alpha', '1', [{ upstream_version: '1', dependencies: [{ product: 'shared', version: '3', role: 'build' }] }]),
      product('beta', '1', [{ upstream_version: '1', dependencies: [{ product: 'shared', version: '3', role: 'runtime' }] }]),
      product('shared', '3', [{ upstream_version: '3', dependencies: [] }]),
    ]),
    product: 'app',
  });
  assert.deepEqual(graph.buildOrder.map((node) => node.product), ['shared', 'alpha', 'beta', 'app']);
  assert.equal(graph.buildOrder.filter((node) => node.product === 'shared').length, 1);
  assert.equal(graph.edges.filter((edge) => edge.to === JSON.stringify(['shared', '3'])).length, 2);
});

test('omits optional dependencies by default and includes them only on request', () => {
  const data = catalogue([
    product('app', '1', [{
      upstream_version: '1',
      dependencies: [{ product: 'optional-lib', version: '2', role: 'runtime', optional: true }],
    }]),
    product('optional-lib', '2', [{ upstream_version: '2', dependencies: [] }]),
  ]);
  const minimal = resolveDependencyGraph({ catalogue: data, product: 'app' });
  assert.deepEqual(minimal.buildOrder.map((node) => node.product), ['app']);
  assert.equal(minimal.skippedOptional.length, 1);

  const full = resolveDependencyGraph({ catalogue: data, product: 'app', includeOptional: true });
  assert.deepEqual(full.buildOrder.map((node) => node.product), ['optional-lib', 'app']);
  assert.equal(full.edges[0].optional, true);
});

test('rejects dependency cycles with a readable path', () => {
  const data = catalogue([
    product('alpha', '1', [{ upstream_version: '1', dependencies: [{ product: 'beta', version: '1', role: 'build' }] }]),
    product('beta', '1', [{ upstream_version: '1', dependencies: [{ product: 'alpha', version: '1', role: 'build' }] }]),
  ]);
  assert.throws(() => resolveDependencyGraph({ catalogue: data, product: 'alpha' }), /alpha@1 -> beta@1 -> alpha@1/);
});

test('rejects conflicting exact versions of the same product', () => {
  const data = catalogue([
    product('app', '1', [{
      upstream_version: '1',
      dependencies: [
        { product: 'alpha', version: '1', role: 'build' },
        { product: 'beta', version: '1', role: 'build' },
      ],
    }]),
    product('alpha', '1', [{ upstream_version: '1', dependencies: [{ product: 'shared', version: '1', role: 'build' }] }]),
    product('beta', '1', [{ upstream_version: '1', dependencies: [{ product: 'shared', version: '2', role: 'build' }] }]),
    product('shared', '1', [{ upstream_version: '1', dependencies: [] }, { upstream_version: '2', dependencies: [] }]),
  ]);
  assert.throws(() => resolveDependencyGraph({ catalogue: data, product: 'app' }), /version conflict for "shared": 1 and 2/);
});

test('rejects missing products, missing exact recipes and invalid manifests', () => {
  const missingProduct = catalogue([
    product('app', '1', [{ upstream_version: '1', dependencies: [{ product: 'absent', version: '1', role: 'build' }] }]),
  ]);
  assert.throws(() => resolveDependencyGraph({ catalogue: missingProduct, product: 'app' }), /not present in the catalogue/);

  const missingVersion = catalogue([
    product('app', '1', [{ upstream_version: '1', dependencies: [{ product: 'lib', version: '9', role: 'build' }] }]),
    product('lib', '1', [{ upstream_version: '1', dependencies: [] }]),
  ]);
  assert.throws(() => resolveDependencyGraph({ catalogue: missingVersion, product: 'app' }), /no valid exact recipe for version "9"/);

  const invalid = catalogue([product('broken', '1', [{ upstream_version: '1', dependencies: [] }], 'invalid')]);
  assert.throws(() => resolveDependencyGraph({ catalogue: invalid, product: 'broken' }), /not a valid manifest-backed product/);
});
