import test from 'node:test';
import assert from 'node:assert/strict';
import { getCpuProfile, getGoTargetEnvironment, listCpuProfiles, probeCompilerTarget, resolveCpuProfile, resolveToolchainTarget } from '../src/cpu-profiles.js';

test('catalogue exposes a single x86-64 baseline and ordered ISA-level profiles', () => {
  const profiles = listCpuProfiles();
  assert.deepEqual(profiles.filter((profile) => profile.kind === 'isa-level').map((profile) => profile.id), ['generic', 'x86-64-v2', 'x86-64-v3', 'x86-64-v4']);
  assert.ok(profiles.some((profile) => profile.id === 'ivybridge'));
  assert.ok(profiles.some((profile) => profile.id === 'piledriver'));
  assert.ok(profiles.some((profile) => profile.id === 'znver6'));
  assert.ok(profiles.some((profile) => profile.id === 'diamondrapids'));
  assert.equal(profiles.length, 34);
  assert.equal(profiles.filter((profile) => profile.vendor === 'intel').length, 21);
  assert.equal(profiles.filter((profile) => profile.vendor === 'amd').length, 9);
  for (const excluded of ['atom', 'bonnell', 'silvermont', 'nehalem', 'westmere', 'sandybridge', 'bdver1', 'btver2', 'znver0', 'lujiazui']) {
    assert.equal(profiles.some((profile) => profile.id === excluded), false, `${excluded} must remain out of scope`);
  }
  assert.equal(profiles.some((profile) => profile.id === 'nehalem'), false);
  assert.equal(profiles.filter((profile) => profile.baseline).length, 1);
  assert.deepEqual(profiles[0].minimum_features, ['cmov', 'cx8', 'fpu', 'fxsr', 'mmx', 'sse', 'sse2']);
});

test('generic aliases and unknown hardware resolve conservatively to the baseline', () => {
  assert.equal(getCpuProfile('baseline').id, 'generic');
  assert.equal(getCpuProfile('x86-64-v1').id, 'generic');
  assert.equal(resolveCpuProfile('unlisted-cpu').id, 'generic');
  assert.equal(resolveCpuProfile('unknown').id, 'generic');
  assert.equal(resolveCpuProfile(null).id, 'generic');
  assert.equal(resolveCpuProfile('znver6').id, 'znver6');
  assert.equal(resolveCpuProfile('raptorlake').id, 'alderlake');
  assert.equal(resolveCpuProfile('wildcatlake').id, 'pantherlake');
});

test('every profile declares GCC, Clang, Rust and Go mappings', () => {
  for (const profile of listCpuProfiles()) {
    for (const toolchain of ['gcc', 'clang', 'rust', 'go']) {
      assert.equal(resolveToolchainTarget(profile.id, toolchain).profile, profile.id);
    }
  }
});

test('Go mappings use GOAMD64 levels and document the lack of microarchitecture tuning', () => {
  const target = getGoTargetEnvironment('x86-64-v3');
  assert.deepEqual(target.environment, { GOAMD64: 'v3' });
  assert.equal(target.minimumVersion, '1.18');
  assert.match(target.limitation, /not a vendor CPU target/);
});

test('unknown profiles and unsupported toolchain mappings fail explicitly', () => {
  assert.throws(() => getCpuProfile('native'), /Unknown CPU profile/);
  assert.throws(() => resolveToolchainTarget('generic', 'msvc'), /no declared msvc mapping/);
});

test('compiler probe rejects toolchains without an executable probe adapter', () => {
  assert.throws(() => probeCompilerTarget('generic', 'go'), /not implemented for go/);
});

test('higher x86-64 ISA levels retain every lower-level runtime requirement', () => {
  const profiles = listCpuProfiles().filter((profile) => profile.kind === 'isa-level');
  for (let index = 1; index < profiles.length; index += 1) {
    const previous = new Set(profiles[index - 1].minimum_features);
    for (const feature of previous) {
      assert.ok(profiles[index].minimum_features.includes(feature), `${profiles[index].id} omits lower-level feature ${feature}`);
    }
  }
});

test('Intel and AMD microarchitecture profiles map to compiler CPU targets', () => {
  assert.equal(getCpuProfile('haswell').vendor, 'intel');
  assert.equal(getCpuProfile('znver4').vendor, 'amd');
  assert.deepEqual(resolveToolchainTarget('haswell', 'gcc').args, ['-march=haswell']);
  assert.deepEqual(resolveToolchainTarget('znver4', 'rust').args, ['-C', 'target-cpu=znver4']);
  assert.deepEqual(getGoTargetEnvironment('znver4').environment, { GOAMD64: 'v4' });
  assert.deepEqual(getGoTargetEnvironment('znver4').cgoFlags, { gcc: ['-march=znver4'], clang: ['-march=znver4'] });
});

test('all microarchitecture profiles have vendor identity and all four toolchain mappings', () => {
  const profiles = listCpuProfiles().filter((profile) => profile.kind === 'microarchitecture');
  assert.ok(profiles.length >= 25);
  for (const profile of profiles) {
    assert.ok(['intel', 'amd'].includes(profile.vendor), `${profile.id} has no supported vendor`);
    for (const toolchain of ['gcc', 'clang', 'rust', 'go']) {
      assert.equal(resolveToolchainTarget(profile.id, toolchain).profile, profile.id);
    }
  }
});
