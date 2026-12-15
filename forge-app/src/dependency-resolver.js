/**
 * Resolve an exact, manifest-backed dependency closure in deterministic
 * dependency-first order. This stage plans product/version relationships;
 * platform, CPU and compiler compatibility are checked by the build planner.
 */
export function resolveDependencyGraph({ catalogue, product: rootProductId, version, includeOptional = false }) {
  if (!catalogue || !Array.isArray(catalogue.products)) {
    throw new Error('A loaded product catalogue is required');
  }
  if (typeof rootProductId !== 'string' || !rootProductId) {
    throw new Error('A root product ID is required');
  }

  const products = new Map(catalogue.products.map((product) => [product.id, product]));
  const nodes = new Map();
  const edges = [];
  const skippedOptional = [];
  const selectedVersions = new Map();
  const visiting = [];
  const visited = new Set();

  function selectNode(productId, requestedVersion) {
    const product = products.get(productId);
    if (!product) throw new Error(`Dependency product "${productId}" is not present in the catalogue`);
    if (product.status !== 'valid' || !product.manifest) {
      throw new Error(`Product "${productId}" is not a valid manifest-backed product`);
    }

    const selectedVersion = requestedVersion || product.manifest.default_version;
    if (typeof selectedVersion !== 'string' || !selectedVersion) {
      throw new Error(`Product "${productId}" has no exact version selection`);
    }
    const previousVersion = selectedVersions.get(productId);
    if (previousVersion && previousVersion !== selectedVersion) {
      throw new Error(`Dependency version conflict for "${productId}": ${previousVersion} and ${selectedVersion}`);
    }
    selectedVersions.set(productId, selectedVersion);

    const recipe = product.versions.find((entry) => entry.version === selectedVersion);
    if (!recipe || recipe.status !== 'valid' || !recipe.data) {
      throw new Error(`Product "${productId}" has no valid exact recipe for version "${selectedVersion}"`);
    }
    const key = JSON.stringify([productId, selectedVersion]);
    const node = {
      key,
      product: productId,
      version: selectedVersion,
      recipe_revision: recipe.data.recipe_revision,
      artifact_kind: recipe.data.artifact.kind,
      source: recipe.data.source,
    };
    return { key, node, recipe: recipe.data };
  }

  function visit(productId, requestedVersion) {
    const selected = selectNode(productId, requestedVersion);
    if (visiting.includes(selected.key)) {
      const cycleStart = visiting.indexOf(selected.key);
      const cycle = [...visiting.slice(cycleStart), selected.key]
        .map((key) => JSON.parse(key).join('@'));
      throw new Error(`Dependency cycle detected: ${cycle.join(' -> ')}`);
    }
    if (visited.has(selected.key)) return;

    visiting.push(selected.key);
    const dependencies = [...(selected.recipe.dependencies || [])]
      .sort((a, b) => a.product.localeCompare(b.product) || a.version.localeCompare(b.version));

    for (const dependency of dependencies) {
      if (dependency.optional && !includeOptional) {
        skippedOptional.push({
          from: selected.key,
          product: dependency.product,
          version: dependency.version,
          role: dependency.role,
        });
        continue;
      }
      const child = selectNode(dependency.product, dependency.version);
      edges.push({
        from: selected.key,
        to: child.key,
        role: dependency.role,
        ...(dependency.linkage ? { linkage: dependency.linkage } : {}),
        ...(dependency.cpu_compatibility ? { cpu_compatibility: dependency.cpu_compatibility } : {}),
        ...(dependency.interface ? { interface: dependency.interface } : {}),
        ...(dependency.build_context ? { build_context: dependency.build_context } : {}),
        ...(dependency.optional ? { optional: true } : {}),
      });
      visit(dependency.product, dependency.version);
    }

    visiting.pop();
    visited.add(selected.key);
    nodes.set(selected.key, selected.node);
  }

  const root = selectNode(rootProductId, version);
  visit(rootProductId, root.node.version);

  const buildOrder = [...nodes.values()];
  return {
    root: root.key,
    nodes: buildOrder,
    buildOrder,
    edges,
    skippedOptional,
  };
}
