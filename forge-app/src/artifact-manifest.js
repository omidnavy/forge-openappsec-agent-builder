import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { validateJsonSchema } from './schema-validator.js';

const artifactManifestSchema = JSON.parse(await readFile(new URL('../schemas/artifact-manifest.schema.json', import.meta.url), 'utf8'));

function assert(condition, message) {
  if (!condition) throw new Error('Cannot create Forge artifact manifest: ' + message);
}
function sha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/** Build a deterministic handoff record for one verified OCI artifact. */
export function createArtifactManifest({ node, recipe, result, driver, builder = null, dependencies = [] }) {
  assert(node && typeof node.product === 'string' && typeof node.upstream_version === 'string', 'missing product identity');
  assert(Number.isInteger(node.recipe_revision) && node.recipe_revision > 0, 'invalid recipe revision');
  assert(recipe?.source && typeof recipe.source === 'object', 'missing pinned source declaration');
  assert(result && typeof result.output_file === 'string', 'missing artifact output path');
  assert(Number.isSafeInteger(result.size) && result.size > 0, 'invalid artifact size');
  assert(sha256(result.build_identity), 'invalid resolved build identity');
  assert(sha256(result.planned_build_identity), 'invalid planned build identity');
  assert(result.layout && /^sha256:[a-f0-9]{64}$/.test(result.layout.manifest_digest || ''), 'missing verified OCI manifest digest');
  assert(sha256(result.layout.layout_digest), 'missing verified OCI layout digest');
  assert(sha256(result.layout.archive_sha256), 'missing verified OCI archive checksum');
  const imageCount = result.oci?.image_count ?? result.oci?.manifest_count;
  assert(Number.isInteger(imageCount) && imageCount > 0, 'missing OCI image verification evidence');
  const verifiedLayerCount = Number.isInteger(result.oci.verified_layer_count) ? result.oci.verified_layer_count : null;
  assert(['buildctl', 'buildx'].includes(driver), 'unsupported BuildKit driver');
  const builderEvidence = result.builder_evidence;
  assert(builderEvidence && builderEvidence.schema_version === 1 && builderEvidence.driver === driver &&
    typeof builderEvidence.client_version === 'string' && builderEvidence.client_version &&
    typeof builderEvidence.builder_driver === 'string' && builderEvidence.builder_driver &&
    Array.isArray(builderEvidence.buildkit_versions) && builderEvidence.buildkit_versions.length > 0 &&
    Number.isInteger(builderEvidence.worker_count) && builderEvidence.worker_count > 0 &&
    Array.isArray(builderEvidence.worker_platforms) && builderEvidence.worker_platforms.length > 0 &&
    /^[a-f0-9]{64}$/.test(builderEvidence.worker_configuration_sha256 || ''), 'missing or invalid BuildKit builder evidence');

  const dependencyRecords = (node.dependencies || []).map((dependency) => {
    const artifact = dependencies.find((item) => item.product === dependency.product && item.upstream_version === dependency.version);
    assert(artifact, 'missing built dependency artifact ' + dependency.product + '@' + dependency.version);
    assert(sha256(artifact.build_identity), 'invalid dependency build identity for ' + dependency.product);
    assert(/^sha256:[a-f0-9]{64}$/.test(artifact.manifest_digest || ''), 'invalid dependency manifest digest for ' + dependency.product);
    assert(sha256(artifact.layout_digest), 'invalid dependency layout digest for ' + dependency.product);
    assert(sha256(artifact.archive_sha256), 'invalid dependency archive checksum for ' + dependency.product);
    return {
      product: dependency.product, version: dependency.version, role: dependency.role,
      linkage: dependency.linkage, cpu_compatibility: dependency.cpu_compatibility,
      interface: dependency.interface, optional: dependency.optional === true,
      build_identity: artifact.build_identity, manifest_digest: artifact.manifest_digest,
      layout_digest: artifact.layout_digest, archive_sha256: artifact.archive_sha256,
    };
  }).sort((a, b) => a.product.localeCompare(b.product) || a.version.localeCompare(b.version));

  const rootfs = result.rootfs || null;
  const manifest = {
    schema_version: 1,
    product: { id: node.product, version: node.upstream_version, recipe_revision: node.recipe_revision, artifact_kind: node.artifact_kind },
    source: recipe.source,
    target: {
      platform: node.platform, cpu_profile: node.cpu_profile, toolchain: node.toolchain,
      compiler_version: node.compiler_version, compiler_target: node.compiler_target,
      compiler_args: node.compiler_args,
    },
    build: {
      identity: result.build_identity, planned_identity: result.planned_build_identity,
      driver, builder: builder || null, builder_evidence: builderEvidence, build_context: node.build_context,
      containerfile_sha256: node.build_context?.containerfile_sha256 || null,
      producer_toolchain: result.producer_toolchain || null,
      source_date_epoch: recipe.source_date_epoch ?? null,
    },
    dependencies: dependencyRecords,
    artifact: {
      format: 'oci-image-layout-tar', file: basename(result.output_file), size: result.size,
      sha256: result.layout.archive_sha256, manifest_digest: result.layout.manifest_digest,
      layout_digest: result.layout.layout_digest,
    },
    validation: {
      status: 'passed',
      oci_archive: {
        status: 'passed', image_count: imageCount,
        verified_layer_count: verifiedLayerCount, format: result.oci.format || 'oci-image-layout',
      },
      provider_interfaces: rootfs ? {
        status: 'passed',
        images: rootfs.images.map((image) => ({ os: image.os, architecture: image.architecture, requirements: image.requirements })),
      } : null,
    },
  };
  const validation = validateJsonSchema(manifest, artifactManifestSchema);
  assert(validation.valid, 'generated manifest failed schema validation: ' + validation.errors.join('; '));
  return manifest;
}
