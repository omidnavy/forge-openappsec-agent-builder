import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuildPlan } from '../src/build-planner.js';
import { resolveToolchainTarget } from '../src/cpu-profiles.js';

function product(id, cpuProfiles, recipe, supportedPlatforms = ['linux/amd64']) {
  return {
    id,
    status: 'valid',
    manifest: {
      id,
      default_version: recipe.upstream_version,
      supported_platforms: supportedPlatforms,
      ...(cpuProfiles ? { cpu_profiles: cpuProfiles } : {}),
    },
    versions: [{ version: recipe.upstream_version, status: 'valid', data: {
      recipe_revision: 1,
      source: { kind: 'archive', url: `https://example.invalid/${id}.tar.gz`, revision: 'abc123' },
      artifact: { kind: 'provider', ...(recipe.platforms ? { platforms: recipe.platforms } : {}) },
      ...recipe,
    } }],
  };
}

function reportFor(profileIds, toolchain = 'gcc', compilerVersion = 'gcc test 15') {
  return { results: profileIds.map((profile) => {
    const target = resolveToolchainTarget(profile, toolchain);
    return {
      profile: target.profile,
      toolchain,
      compiler_version: compilerVersion,
      target: target.target,
      args: [...target.args],
      supported: true,
      checks: (toolchain === 'rust' ? ['rust'] : ['c', 'c++']).map((language) => ({ language, supported: true })),
    };
  }) };
}

function catalogue(products) { return { products }; }


function cLibraryProvider() {
  return {
    kind: 'c-library',
    name: 'zlib',
    version: '1.4',
    abi: '1',
    linkages: ['shared'],
    headers: ['zlib.h'],
    libraries: [{ name: 'z', linkage: 'shared', soname: 'libz.so.1' }],
  };
}

function cLibraryRequirement(overrides = {}) {
  return {
    kind: 'c-library',
    name: 'zlib',
    version: '1.4',
    abi: '1',
    linkage: 'shared',
    headers: ['zlib.h'],
    libraries: [{ name: 'z', soname: 'libz.so.1' }],
    ...overrides,
  };
}

test('marks dependency plan ready when declared provider interface and ABI match', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'both',
        linkage: 'shared', interface: cLibraryRequirement(),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  const plan = createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.executable, false);
  assert.deepEqual(plan.dependency_edges[0].interface, {
    kind: 'c-library', name: 'zlib', version: '1.4', abi: '1',
    linkage: 'shared', headers: ['zlib.h'],
    libraries: [{ name: 'z', soname: 'libz.so.1' }],
  });
});

test('rejects dependency provider ABI mismatches', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'runtime',
        linkage: 'shared', interface: cLibraryRequirement({ abi: '2' }),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /Artifact ABI mismatch/);
});


test('rejects a dependency edge whose linkage conflicts with its interface requirement', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'runtime',
        linkage: 'static', interface: cLibraryRequirement({ linkage: 'shared' }),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /conflicts with interface linkage/);
});

test('rejects provider interfaces missing required headers or library SONAMEs', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'build',
        linkage: 'shared', interface: cLibraryRequirement({ headers: ['zlib.h', 'zconf.h'] }),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /required header "zconf.h"/);
});

test('rejects dependency linkage when provider does not export that linkage', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'runtime',
        linkage: 'static', interface: cLibraryRequirement({ linkage: 'static' }),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /Artifact linkage mismatch/);
});

test('creates a deterministic ready plan for a standalone product', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
  })]);
  const input = {
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  };
  const first = createBuildPlan(input);
  const second = createBuildPlan(input);
  assert.equal(first.status, 'ready');
  assert.equal(first.executable, false);
  assert.equal(first.build_order[0].build_identity, second.build_order[0].build_identity);
  assert.match(first.build_order[0].build_identity, /^[a-f0-9]{64}$/);
});

test('includes the recipe source date epoch in the plan and build identity', () => {
  const data = catalogue([product('solo', ['generic'], { upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [] })]);
  const recipe = data.products[0].versions[0].data;
  recipe.source_date_epoch = 1700000000;
  const input = { catalogue: data, product: 'solo', platform: 'linux/amd64', cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15', compilerReport: reportFor(['generic']) };
  const first = createBuildPlan(input);
  assert.equal(first.build_order[0].source_date_epoch, 1700000000);
  const identity = first.build_order[0].build_identity;
  recipe.source_date_epoch = 1700000001;
  assert.notEqual(createBuildPlan(input).build_order[0].build_identity, identity);
});

test('rejects unsupported product and recipe platforms', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
  }, ['linux/arm64'])]);
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /does not support platform/);
});

test('requires exact matching compiler capability evidence for every selected profile', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
  })]);
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 16',
    compilerReport: reportFor(['generic']),
  }), /Compiler capability unknown/);
});

test('defaults unknown CPU selection to generic only when selection is omitted', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
  })]);
  const plan = createBuildPlan({
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  });
  assert.equal(plan.requested_cpu_profile, 'generic');
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'typo-profile', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /Unknown CPU profile/);
});

test('allows an explicitly generic-baseline dependency under an optimized root', () => {
  const data = catalogue([
    product('app', ['generic', 'haswell'], {
      upstream_version: '1.0', cpu_profiles: ['generic', 'haswell'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'runtime', linkage: 'shared', cpu_compatibility: 'generic-baseline' }],
    }),
    product('lib', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  const plan = createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'haswell', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic', 'haswell']),
  });
  assert.equal(plan.status, 'provisional');
  assert.deepEqual(plan.build_order.map((node) => [node.product, node.cpu_profile]), [
    ['lib', 'generic'], ['app', 'haswell'],
  ]);
  assert.match(plan.limitations.join(' '), /no declared artifact interface contract/);
});

test('does not silently treat an undeclared optimized dependency as generic-baseline', () => {
  const data = catalogue([
    product('app', ['haswell'], {
      upstream_version: '1.0', cpu_profiles: ['haswell'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'build' }],
    }),
    product('lib', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'haswell', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic', 'haswell']),
  }), /does not declare CPU profile "haswell"/);
});

test('marks dependency-bearing plans provisional, not executable', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'build', cpu_compatibility: 'same-profile' }],
    }),
    product('lib', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  const plan = createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  });
  assert.equal(plan.status, 'provisional');
  assert.equal(plan.executable, false);
});

test('rejects conflicting CPU requirements for a shared dependency', () => {
  const data = catalogue([
    product('app', ['haswell'], {
      upstream_version: '1.0', cpu_profiles: ['haswell'],
      dependencies: [
        { product: 'left', version: '1.0', role: 'build' },
        { product: 'right', version: '1.0', role: 'build' },
      ],
    }),
    product('left', ['haswell'], {
      upstream_version: '1.0', cpu_profiles: ['haswell'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'build', cpu_compatibility: 'generic-baseline' }],
    }),
    product('right', ['haswell'], {
      upstream_version: '1.0', cpu_profiles: ['haswell'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'build' }],
    }),
    product('lib', ['generic', 'haswell'], {
      upstream_version: '1.0', cpu_profiles: ['generic', 'haswell'], dependencies: [],
    }),
  ]);
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'haswell', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic', 'haswell']),
  }), /CPU profile conflict for shared dependency/);
});

test('includes inspected build-context digests in artifact identities', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
    build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile'], build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } },
  })]);
  const key = JSON.stringify(['solo', '1.0']);
  const input = {
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  };
  const first = createBuildPlan({ ...input, buildContextDigests: new Map([[key, { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] }]]) });
  const unchanged = createBuildPlan({ ...input, buildContextDigests: new Map([[key, { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] }]]) });
  const changed = createBuildPlan({ ...input, buildContextDigests: new Map([[key, { context_digest: 'c'.repeat(64), containerfile_sha256: 'd'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] }]]) });
  assert.equal(first.build_order[0].build_identity, unchanged.build_order[0].build_identity);
  assert.notEqual(first.build_order[0].build_identity, changed.build_order[0].build_identity);
  assert.deepEqual(first.build_order[0].build_context, { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64) });
});

test('refuses to plan a recipe with a declared build context when its files were not inspected', () => {
  const data = catalogue([product('solo', ['generic'], {
    upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
    build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile'], build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } },
  })]);
  assert.throws(() => createBuildPlan({
    catalogue: data, product: 'solo', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  }), /Missing inspected build-context digest/);
});

test('propagates a dependency build-context change into the consumer build identity', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{ product: 'lib', version: '1.0', role: 'build' }],
    }),
    product('lib', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [],
      build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile'], build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } },
    }),
  ]);
  const key = JSON.stringify(['lib', '1.0']);
  const input = {
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  };
  const first = createBuildPlan({ ...input, buildContextDigests: new Map([[key, { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] }]]) });
  const changed = createBuildPlan({ ...input, buildContextDigests: new Map([[key, { context_digest: 'c'.repeat(64), containerfile_sha256: 'd'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] }]]) });
  const firstApp = first.build_order.find((node) => node.product === 'app');
  const changedApp = changed.build_order.find((node) => node.product === 'app');
  assert.notEqual(firstApp.build_identity, changedApp.build_identity);
});

test('renders explicitly mapped build arguments into the plan', () => {
  const data = catalogue([product('solo', ['generic'], { upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [], build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile'], build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET', compiler_flags: { gcc: 'CPU_CFLAGS' } } } })]);
  const key = JSON.stringify(['solo', '1.0']);
  const evidence = { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64), declared_build_args: ['CPU_TARGET', 'CPU_CFLAGS'] };
  const plan = createBuildPlan({ catalogue: data, product: 'solo', platform: 'linux/amd64', cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15', compilerReport: reportFor(['generic']), buildContextDigests: new Map([[key, evidence]]) });
  assert.deepEqual(plan.build_order[0].build_arguments.build_args, { CPU_TARGET: 'generic', CPU_CFLAGS: '-march=x86-64' });
});

test('rejects a toolchain not explicitly supported by the recipe build context', () => {
  const data = catalogue([product('solo', ['generic'], { upstream_version: '1.0', cpu_profiles: ['generic'], dependencies: [], build_context: { containerfile: 'Containerfile', context: '.', include: ['Containerfile'], build_arguments: { toolchains: ['gcc'], cpu_profile: 'CPU_TARGET' } } })]);
  const key = JSON.stringify(['solo', '1.0']);
  const evidence = { context_digest: 'a'.repeat(64), containerfile_sha256: 'b'.repeat(64), declared_build_args: ['CPU_TARGET'] };
  assert.throws(() => createBuildPlan({ catalogue: data, product: 'solo', platform: 'linux/amd64', cpuProfile: 'generic', toolchain: 'clang', compilerVersion: 'clang test 21', compilerReport: reportFor(['generic'], 'clang', 'clang test 21'), buildContextDigests: new Map([[key, evidence]]) }), /does not support toolchain: clang/);
});


test('carries declared provider interfaces into the planned artifact node', () => {
  const data = catalogue([product('zlib-shared', ['generic'], {
    upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
  })]);
  const interfaces = { provides: [cLibraryProvider()] };
  data.products[0].versions[0].data.artifact.interfaces = interfaces;
  const plan = createBuildPlan({
    catalogue: data, product: 'zlib-shared', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  });
  assert.deepEqual(plan.build_order[0].artifact_interfaces, interfaces);
});


test('preserves explicit BuildKit named-context aliases on dependency edges', () => {
  const data = catalogue([
    product('app', ['generic'], {
      upstream_version: '1.0', cpu_profiles: ['generic'],
      dependencies: [{
        product: 'zlib-shared', version: '1.4', role: 'both',
        linkage: 'shared', build_context: 'zlib_provider', interface: cLibraryRequirement(),
      }],
    }),
    product('zlib-shared', ['generic'], {
      upstream_version: '1.4', cpu_profiles: ['generic'], dependencies: [],
    }),
  ]);
  data.products[1].versions[0].data.artifact.interfaces = { provides: [cLibraryProvider()] };
  const plan = createBuildPlan({
    catalogue: data, product: 'app', platform: 'linux/amd64',
    cpuProfile: 'generic', toolchain: 'gcc', compilerVersion: 'gcc test 15',
    compilerReport: reportFor(['generic']),
  });
  assert.equal(plan.build_order.at(-1).dependencies[0].build_context, 'zlib_provider');
  assert.equal(plan.dependency_edges[0].build_context, 'zlib_provider');
});
