import test from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactManifest } from '../src/artifact-manifest.js';
import { validateManifest } from '../src/catalogue.js';

const digest = (character) => character.repeat(64);
function fixture() {
  const node = {
    product: 'consumer', upstream_version: '1.0.0', recipe_revision: 2,
    artifact_kind: 'oci-image', platform: 'linux/amd64', cpu_profile: 'generic',
    toolchain: 'gcc', compiler_version: '14.2.0', compiler_target: 'x86-64',
    compiler_args: ['-march=x86-64'],
    build_context: { context_digest: digest('1'), containerfile_sha256: digest('2') },
    dependencies: [{
      product: 'zlib-shared', version: '1.4', role: 'build', linkage: 'shared',
      cpu_compatibility: 'same-profile', interface: { kind: 'c-library', name: 'zlib' }, optional: false,
    }],
  };
  const dependency = {
    product: 'zlib-shared', upstream_version: '1.4', build_identity: digest('3'),
    manifest_digest: 'sha256:' + digest('4'), layout_digest: digest('5'), archive_sha256: digest('6'),
  };
  const result = {
    output_file: '/tmp/consumer.oci.tar', size: 4096,
    build_identity: digest('7'), planned_build_identity: digest('8'),
    layout: { manifest_digest: 'sha256:' + digest('9'), layout_digest: digest('a'), archive_sha256: digest('b') },
    oci: { image_count: 1, verified_layer_count: 2 },
    builder_evidence: { schema_version: 1, driver: 'buildx', client_version: 'Docker 29.0.0', plugin_version: 'buildx 0.30.0', builder_driver: 'docker-container', buildkit_versions: ['v0.20.2'], worker_count: 1, worker_platforms: ['linux/amd64'], worker_configuration_sha256: digest('d') },
    rootfs: { images: [{
      os: 'linux', architecture: 'amd64',
      requirements: { valid: true, headers: [{ header: 'zlib.h', present: true }], sonames: [] },
    }] },
  };
  return { node, recipe: { source: { kind: 'archive', url: 'https://example.invalid/src.tar.gz', sha256: digest('c') }, source_date_epoch: 1700000000 }, result, dependency };
}

test('creates a deterministic Factory handoff manifest with actual dependency and OCI digests', () => {
  const data = fixture();
  const args = { ...data, driver: 'buildx', builder: 'atlas-builder', dependencies: [data.dependency] };
  const first = createArtifactManifest(args);
  assert.deepEqual(createArtifactManifest(args), first);
  assert.equal(first.schema_version, 1);
  assert.equal(first.product.id, 'consumer');
  assert.equal(first.source.sha256, digest('c'));
  assert.equal(first.target.cpu_profile, 'generic');
  assert.equal(first.build.identity, digest('7'));
  assert.equal(first.build.builder_evidence.worker_configuration_sha256, digest('d'));
  assert.equal(first.build.producer_toolchain, null);
  assert.equal(first.build.source_date_epoch, 1700000000);
  assert.equal(first.dependencies[0].manifest_digest, 'sha256:' + digest('4'));
  assert.equal(first.artifact.sha256, digest('b'));
  assert.equal(first.validation.status, 'passed');
  assert.equal(first.validation.provider_interfaces.images[0].requirements.valid, true);
  assert.equal(JSON.stringify(first).includes('/tmp/consumer.oci.tar'), false);
});

test('rejects missing dependency artifacts and incomplete OCI digest evidence', () => {
  const data = fixture();
  assert.throws(() => createArtifactManifest({ ...data, driver: 'buildx' }), /missing built dependency artifact/);
  const broken = { ...data.result, layout: { ...data.result.layout, archive_sha256: 'bad' } };
  assert.throws(() => createArtifactManifest({ ...data, result: broken, driver: 'buildx', dependencies: [data.dependency] }), /OCI archive checksum/);
});

test('supports standalone OCI results and does not invent provider-interface validation', () => {
  const data = fixture();
  const node = { ...data.node, dependencies: [] };
  const result = { ...data.result, oci: { manifest_count: 1, format: 'oci-image-layout' }, rootfs: undefined,
    builder_evidence: { ...data.result.builder_evidence, driver: 'buildctl', plugin_version: null, builder_driver: 'buildctl' } };
  const manifest = createArtifactManifest({ node, recipe: data.recipe, result, driver: 'buildctl', dependencies: [] });
  assert.deepEqual(manifest.dependencies, []);
  assert.equal(manifest.validation.provider_interfaces, null);
  assert.equal(manifest.validation.oci_archive.verified_layer_count, null);
});

test('validates generated artifact manifests against the published schema', () => {
  const data = fixture();
  const manifest = createArtifactManifest({ ...data, driver: 'buildx', dependencies: [data.dependency] });
  assert.equal(validateManifest(manifest, 'artifactManifest').valid, true);

  const invalidToolchain = { ...data.node, toolchain: 'mystery-compiler' };
  assert.throws(
    () => createArtifactManifest({ ...data, node: invalidToolchain, driver: 'buildx', dependencies: [data.dependency] }),
    /generated manifest failed schema validation:.*target.toolchain/
  );
});

test('artifact schema accepts nullable build evidence and rejects unknown top-level fields', () => {
  const data = fixture();
  const manifest = createArtifactManifest({
    ...data,
    node: { ...data.node, build_context: null, dependencies: [] },
    result: { ...data.result, builder_evidence: { ...data.result.builder_evidence, driver: 'buildctl', plugin_version: null, builder_driver: 'buildctl' } },
    driver: 'buildctl',
    builder: null,
    dependencies: [],
  });
  assert.equal(manifest.build.builder, null);
  assert.equal(manifest.build.build_context, null);
  assert.equal(manifest.build.producer_toolchain, null);
  assert.equal(manifest.build.source_date_epoch, 1700000000);
  assert.equal(validateManifest(manifest, 'artifactManifest').valid, true);

  const invalid = { ...manifest, unrecognized: true };
  const result = validateManifest(invalid, 'artifactManifest');
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('unknown property')));
});
