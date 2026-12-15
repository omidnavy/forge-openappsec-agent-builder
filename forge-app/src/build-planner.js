import { createHash } from 'node:crypto';
import { resolveDependencyGraph } from './dependency-resolver.js';
import { assessCompilerCapability } from './compiler-capabilities.js';
import { getCpuProfile, resolveCpuProfile } from './cpu-profiles.js';

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function buildIdentity(input) {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

function declaredCpuProfiles(product, recipe) {
  if (Array.isArray(recipe.cpu_profiles)) return recipe.cpu_profiles;
  if (Array.isArray(product.manifest.cpu_profiles)) return product.manifest.cpu_profiles;
  return ['generic'];
}

function assertPlatform(node, product, recipe, platform) {
  const productPlatforms = product.manifest.supported_platforms || [];
  if (!productPlatforms.includes(platform)) {
    throw new Error(`Product "${node.product}@${node.version}" does not support platform "${platform}"`);
  }
  const recipePlatforms = recipe.artifact.platforms;
  if (Array.isArray(recipePlatforms) && !recipePlatforms.includes(platform)) {
    throw new Error(`Recipe "${node.product}@${node.version}" does not support platform "${platform}"`);
  }
}

function chooseNodeProfile({ node, product, recipe, requestedProfile, parentProfile, compatibility }) {
  const allowed = declaredCpuProfiles(product, recipe);
  let selected;
  if (compatibility === 'generic-baseline') {
    selected = 'generic';
    if (!allowed.includes('generic')) {
      throw new Error(`Dependency "${node.product}@${node.version}" declares generic-baseline compatibility but does not declare the generic CPU profile`);
    }
    if (!getCpuProfile('generic').baseline) {
      throw new Error('The generic CPU profile is not marked as a baseline profile');
    }
  } else {
    selected = parentProfile || requestedProfile;
    if (!allowed.includes(selected)) {
      throw new Error(`Product "${node.product}@${node.version}" does not declare CPU profile "${selected}" (dependency policy: same-profile)`);
    }
  }
  return resolveCpuProfile(selected).id;
}

/**
 * Create a deterministic, non-executing build plan.
 *
 * The compiler report must be current for the exact compiler version and
 * target mapping. Dependency CPU compatibility defaults to same-profile;
 * generic-baseline must be explicitly declared on the dependency edge.
 * Plans containing dependencies remain provisional until artifact ABI/interface
 * compatibility is modeled. This function never invokes a builder.
 */
export function createBuildPlan({
  catalogue,
  product,
  version,
  platform,
  cpuProfile,
  toolchain,
  compilerVersion,
  compilerReport,
  includeOptional = false,
}) {
  if (typeof platform !== 'string' || !platform) throw new Error('A target platform is required');
  if (!['gcc', 'clang', 'rust'].includes(toolchain)) {
    throw new Error('Build planning currently supports compiler toolchains: gcc, clang, rust');
  }
  if (typeof compilerVersion !== 'string' || !compilerVersion) {
    throw new Error('An exact compiler version is required');
  }
  if (!compilerReport) throw new Error('A compiler capability report is required');
  const requestedProfile = resolveCpuProfile(cpuProfile || 'generic').id;
  if (cpuProfile && requestedProfile === 'generic' && cpuProfile !== 'generic') {
    throw new Error(`Unknown CPU profile: ${cpuProfile}`);
  }
  const graph = resolveDependencyGraph({ catalogue, product, version, includeOptional });
  const productById = new Map(catalogue.products.map((entry) => [entry.id, entry]));
  const nodeByKey = new Map(graph.nodes.map((node) => [node.key, node]));
  const recipeByKey = new Map();
  for (const node of graph.nodes) {
    const owner = productById.get(node.product);
    const recipe = owner.versions.find((entry) => entry.version === node.version)?.data;
    if (!recipe) throw new Error(`Missing recipe data for ${node.product}@${node.version}`);
    recipeByKey.set(node.key, recipe);
    assertPlatform(node, owner, recipe, platform);
  }

  const profileByKey = new Map([[graph.root, chooseNodeProfile({
    node: nodeByKey.get(graph.root),
    product: productById.get(product),
    recipe: recipeByKey.get(graph.root),
    requestedProfile,
  })]]);

  for (const edge of graph.edges) {
    const parentProfile = profileByKey.get(edge.from);
    const child = nodeByKey.get(edge.to);
    const selected = chooseNodeProfile({
      node: child,
      product: productById.get(child.product),
      recipe: recipeByKey.get(edge.to),
      requestedProfile,
      parentProfile,
      compatibility: edge.cpu_compatibility || 'same-profile',
    });
    const previous = profileByKey.get(edge.to);
    if (previous && previous !== selected) {
      throw new Error(`CPU profile conflict for shared dependency "${child.product}@${child.version}": ${previous} versus ${selected}`);
    }
    profileByKey.set(edge.to, selected);
  }

  const plannedNodes = [];
  const identityByKey = new Map();
  for (const node of graph.buildOrder) {
    const selectedProfile = profileByKey.get(node.key);
    if (!selectedProfile) throw new Error(`No CPU profile was resolved for ${node.product}@${node.version}`);
    const capability = assessCompilerCapability({
      report: compilerReport,
      profileId: selectedProfile,
      toolchain,
      compilerVersion,
    });
    if (capability.status !== 'supported') {
      throw new Error(`Compiler capability ${capability.status} for ${node.product}@${node.version} using ${selectedProfile}/${toolchain}: ${capability.reason || 'target is unsupported'}`);
    }

    const dependencies = graph.edges
      .filter((edge) => edge.from === node.key)
      .map((edge) => ({
        product: nodeByKey.get(edge.to).product,
        version: nodeByKey.get(edge.to).version,
        role: edge.role,
        linkage: edge.linkage || null,
        cpu_compatibility: edge.cpu_compatibility || 'same-profile',
        optional: edge.optional === true,
        build_identity: identityByKey.get(edge.to),
      }))
      .sort((a, b) => a.product.localeCompare(b.product) || a.version.localeCompare(b.version));

    const identityInput = {
      product: node.product,
      upstream_version: node.version,
      recipe_revision: node.recipe_revision,
      source: node.source,
      artifact_kind: node.artifact_kind,
      platform,
      cpu_profile: selectedProfile,
      toolchain,
      compiler_version: compilerVersion,
      dependencies,
    };
    const identity = buildIdentity(identityInput);
    identityByKey.set(node.key, identity);
    plannedNodes.push({
      product: node.product,
      upstream_version: node.version,
      recipe_revision: node.recipe_revision,
      artifact_kind: node.artifact_kind,
      platform,
      cpu_profile: selectedProfile,
      toolchain,
      compiler_version: compilerVersion,
      compiler_target: capability.target,
      compiler_args: capability.args,
      dependencies,
      build_identity: identity,
    });
  }

  const provisional = graph.edges.length > 0;
  return {
    schema_version: 1,
    status: provisional ? 'provisional' : 'ready',
    executable: false,
    root: product,
    root_version: nodeByKey.get(graph.root).version,
    platform,
    requested_cpu_profile: requestedProfile,
    toolchain,
    compiler_version: compilerVersion,
    build_order: plannedNodes,
    skipped_optional: graph.skippedOptional,
    dependency_edges: graph.edges.map((edge) => ({
      from: nodeByKey.get(edge.from).product,
      to: nodeByKey.get(edge.to).product,
      role: edge.role,
      linkage: edge.linkage || null,
      cpu_compatibility: edge.cpu_compatibility || 'same-profile',
      optional: edge.optional === true,
    })),
    limitations: provisional
      ? ['Artifact ABI/interface compatibility is not yet modeled. This dependency-bearing plan is provisional and must not be executed.']
      : ['Runtime CPU/OS-state compatibility enforcement is not implemented; deployment compatibility must be enforced separately.'],
  };
}
