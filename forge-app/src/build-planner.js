import { createHash } from 'node:crypto';
import { resolveDependencyGraph } from './dependency-resolver.js';
import { assessCompilerCapability } from './compiler-capabilities.js';
import { getCpuProfile, resolveCpuProfile } from './cpu-profiles.js';
import { renderBuildArguments } from './containerfile-generator.js';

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

function assertArtifactInterface(edge, providerRecipe, consumer, provider) {
  const requirement = edge.interface;
  if (!requirement) return null;
  const declarations = providerRecipe.artifact.interfaces?.provides || [];
  const declaration = declarations.find((item) => item.kind === requirement.kind && item.name === requirement.name);
  if (!declaration) {
    throw new Error(`Dependency interface "${requirement.kind}:${requirement.name}" required by ${consumer.product}@${consumer.version} is not provided by ${provider.product}@${provider.version}`);
  }
  if (declaration.version !== requirement.version) {
    throw new Error(`Artifact interface version mismatch for "${requirement.name}": required ${requirement.version}, provided ${declaration.version}`);
  }
  if (declaration.abi !== requirement.abi) {
    throw new Error(`Artifact ABI mismatch for "${requirement.name}": required ${requirement.abi}, provided ${declaration.abi}`);
  }
  if (!declaration.linkages.includes(requirement.linkage)) {
    throw new Error(`Artifact linkage mismatch for "${requirement.name}": required ${requirement.linkage}`);
  }
  if (edge.linkage && edge.linkage !== requirement.linkage) {
    throw new Error(`Dependency linkage "${edge.linkage}" conflicts with interface linkage "${requirement.linkage}" for "${requirement.name}"`);
  }
  const providerHeaders = new Set(declaration.headers || []);
  for (const header of requirement.headers || []) {
    if (!providerHeaders.has(header)) throw new Error(`Artifact interface "${requirement.name}" does not provide required header "${header}"`);
  }
  const providerLibraries = declaration.libraries || [];
  for (const requiredLibrary of requirement.libraries || []) {
    const found = providerLibraries.some((library) =>
      library.name === requiredLibrary.name &&
      library.linkage === requirement.linkage &&
      (requiredLibrary.soname === undefined || library.soname === requiredLibrary.soname));
    if (!found) throw new Error(`Artifact interface "${requirement.name}" does not provide required ${requirement.linkage} library "${requiredLibrary.name}"${requiredLibrary.soname ? ` (${requiredLibrary.soname})` : ''}`);
  }
  return {
    kind: declaration.kind,
    name: declaration.name,
    version: declaration.version,
    abi: declaration.abi,
    linkage: requirement.linkage,
    headers: [...(requirement.headers || [])].sort(),
    libraries: [...(requirement.libraries || [])].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * Create a deterministic, non-executing build plan.
 *
 * The compiler report must be current for the exact compiler version and
 * target mapping. Dependency CPU compatibility defaults to same-profile;
 * generic-baseline must be explicitly declared on the dependency edge.
 * Dependency edges with declared artifact interfaces are checked against the
 * provider recipe. Edges without an interface contract remain provisional.
 * This function never invokes a builder.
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
  buildContextDigests = new Map(),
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
  if (!(buildContextDigests instanceof Map)) throw new Error('buildContextDigests must be a Map keyed by exact product/version node IDs');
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

  const resolvedInterfaces = new Map();
  for (const edge of graph.edges) {
    if (!edge.interface) continue;
    const providerNode = nodeByKey.get(edge.to);
    const consumerNode = nodeByKey.get(edge.from);
    const resolved = assertArtifactInterface(
      edge,
      recipeByKey.get(edge.to),
      consumerNode,
      providerNode,
    );
    resolvedInterfaces.set(edge, resolved);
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

    const recipe = recipeByKey.get(node.key);
    const contextEvidence = recipe.build_context ? buildContextDigests.get(node.key) : null;
    if (recipe.build_context && !contextEvidence) {
      throw new Error(`Missing inspected build-context digest for ${node.product}@${node.version}`);
    }
    if (contextEvidence && (
      !/^[a-f0-9]{64}$/.test(contextEvidence.context_digest || '') ||
      !/^[a-f0-9]{64}$/.test(contextEvidence.containerfile_sha256 || '')
    )) {
      throw new Error(`Invalid build-context digest evidence for ${node.product}@${node.version}`);
    }
    const buildContextIdentity = contextEvidence ? {
      context_digest: contextEvidence.context_digest,
      containerfile_sha256: contextEvidence.containerfile_sha256,
    } : null;
    const renderedBuildArguments = recipe.build_context ? renderBuildArguments({ recipe, profileId: selectedProfile, toolchain, compilerArgs: capability.args, compilerTarget: capability.target, contextEvidence }) : null;
    const dependencies = graph.edges
      .filter((edge) => edge.from === node.key)
      .map((edge) => ({
        product: nodeByKey.get(edge.to).product,
        version: nodeByKey.get(edge.to).version,
        role: edge.role,
        linkage: edge.linkage || null,
        cpu_compatibility: edge.cpu_compatibility || 'same-profile',
        interface: resolvedInterfaces.get(edge),
        build_context: edge.build_context || null,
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
      source_date_epoch: recipe.source_date_epoch ?? null,
      build_context: buildContextIdentity,
      build_arguments: renderedBuildArguments?.build_args || null,
      artifact_interfaces: recipe.artifact.interfaces || null,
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
      source_date_epoch: recipe.source_date_epoch ?? null,
      compiler_target: capability.target,
      compiler_args: capability.args,
      build_context: buildContextIdentity,
      build_arguments: renderedBuildArguments,
      artifact_interfaces: recipe.artifact.interfaces || null,
      dependencies,
      build_identity: identity,
    });
  }

  const provisional = graph.edges.some((edge) => !edge.interface);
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
      interface: resolvedInterfaces.get(edge),
      build_context: edge.build_context || null,
    })),
    limitations: provisional
      ? ['One or more dependency edges have no declared artifact interface contract; this plan is provisional and must not be executed.']
      : ['Runtime CPU/OS-state compatibility enforcement is not implemented; deployment compatibility must be enforced separately.'],
  };
}
