import test from 'node:test';
import assert from 'node:assert/strict';
import { getCpuProfile } from '../src/cpu-profiles.js';
import { assessRuntimeCpuCompatibility } from '../src/runtime-cpu-compatibility.js';

function reportFor(profileId, overrides = {}) {
  const profile = getCpuProfile(profileId);
  return {
    schema_version: 1,
    architecture: 'x86_64',
    coverage: 'all-process-available-logical-cpus',
    available_cpu_ids: [0],
    cpus: [{
      logical_id: 0,
      vendor: profile.vendor || 'intel',
      features: [...profile.minimum_features],
      xcr0: profile.minimum_features.some((feature) => feature.startsWith('amx_')) ? '0x600e7' :
        profile.minimum_features.some((feature) => feature.startsWith('avx512')) ? '0xe7' :
          profile.minimum_features.some((feature) => ['avx', 'avx2', 'fma', 'f16c'].includes(feature)) ? '0x7' : '0x3',
      ...(profile.minimum_features.some((feature) => feature.startsWith('amx_')) ? { amx_tile_permission: true } : {}),
      ...overrides,
    }],
  };
}

test('accepts a complete generic baseline runtime report', () => {
  const result = assessRuntimeCpuCompatibility({ profileId: 'generic', report: reportFor('generic') });
  assert.equal(result.status, 'compatible');
  assert.equal(result.checked_logical_cpus, 1);
  assert.deepEqual(result.failures, []);
});

test('accepts an optimized profile only when every required CPU feature is present', () => {
  const result = assessRuntimeCpuCompatibility({ profileId: 'haswell', report: reportFor('haswell') });
  assert.equal(result.status, 'compatible');
  const report = reportFor('haswell');
  report.cpus[0].features = report.cpus[0].features.filter((feature) => feature !== 'avx2');
  const rejected = assessRuntimeCpuCompatibility({ profileId: 'haswell', report });
  assert.equal(rejected.status, 'incompatible');
  assert.ok(rejected.failures.some((failure) => failure.missing_features?.includes('avx2')));
});

test('rejects Intel-specific profiles on AMD hardware and vice versa', () => {
  const intelOnAmd = assessRuntimeCpuCompatibility({ profileId: 'haswell', report: { ...reportFor('haswell'), cpus: [{ ...reportFor('haswell').cpus[0], vendor: 'amd' }] } });
  assert.equal(intelOnAmd.status, 'incompatible');
  assert.ok(intelOnAmd.failures.some((failure) => failure.reason === 'cpu-vendor-mismatch'));

  const amdReport = reportFor('znver4');
  const amdOnIntel = assessRuntimeCpuCompatibility({ profileId: 'znver4', report: { ...amdReport, cpus: [{ ...amdReport.cpus[0], vendor: 'intel' }] } });
  assert.equal(amdOnIntel.status, 'incompatible');
});

test('checks every process-available logical CPU, including heterogeneous hybrid cores', () => {
  const report = reportFor('alderlake');
  report.available_cpu_ids.push(1);
  report.cpus.push({
    ...report.cpus[0],
    logical_id: 1,
    features: report.cpus[0].features.filter((feature) => feature !== 'avx_vnni'),
  });
  const result = assessRuntimeCpuCompatibility({ profileId: 'alderlake', report });
  assert.equal(result.status, 'incompatible');
  assert.ok(result.failures.some((failure) => failure.logical_id === 1 && failure.missing_features?.includes('avx_vnni')));
});

test('requires OS-enabled XCR0 state for AVX and AVX-512 profiles', () => {
  const avx = reportFor('haswell');
  avx.cpus[0].xcr0 = '0x3';
  assert.ok(assessRuntimeCpuCompatibility({ profileId: 'haswell', report: avx }).failures.some((failure) => failure.reason === 'os-state-not-enabled'));

  const avx512 = reportFor('sapphirerapids');
  avx512.cpus[0].xcr0 = '0x7';
  assert.ok(assessRuntimeCpuCompatibility({ profileId: 'sapphirerapids', report: avx512 }).failures.some((failure) => failure.reason === 'os-state-not-enabled'));
});

test('requires XCR0 tile state and Linux AMX tile permission for AMX profiles', () => {
  const report = reportFor('sapphirerapids');
  report.cpus[0].xcr0 = '0xe7';
  report.cpus[0].amx_tile_permission = false;
  const result = assessRuntimeCpuCompatibility({ profileId: 'sapphirerapids', report });
  assert.equal(result.status, 'incompatible');
  assert.ok(result.failures.some((failure) => failure.reason === 'os-state-not-enabled'));
  assert.ok(result.failures.some((failure) => failure.reason === 'amx-tile-permission-not-enabled'));
});

test('returns unknown rather than compatible for incomplete or malformed runtime evidence', () => {
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: null }).status, 'unknown');
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: { schema_version: 1, architecture: 'x86_64', cpus: [] } }).status, 'unknown');
  const report = reportFor('generic');
  report.cpus[0].xcr0 = 'not-hex';
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report }).status, 'unknown');
});

test('requires explicit complete-CPU coverage rather than accepting a partial sample', () => {
  const report = reportFor('generic');
  report.coverage = 'sampled-cpus';
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report }).status, 'unknown');
});

test('requires the declared process-available CPU ID set to exactly match every observed CPU record', () => {
  const missing = reportFor('generic');
  missing.available_cpu_ids = [0, 1];
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: missing }).status, 'unknown');

  const extra = reportFor('generic');
  extra.available_cpu_ids = [0, 1];
  extra.cpus.push({ ...extra.cpus[0], logical_id: 1 });
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: extra }).status, 'compatible');

  const duplicate = reportFor('generic');
  duplicate.available_cpu_ids = [0, 0];
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: duplicate }).status, 'unknown');
});

test('rejects unknown report fields and malformed CPU feature entries', () => {
  const extra = reportFor('generic');
  extra.unreviewed_claim = true;
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: extra }).status, 'unknown');

  const malformed = reportFor('generic');
  malformed.cpus[0].features.push('');
  assert.equal(assessRuntimeCpuCompatibility({ profileId: 'generic', report: malformed }).status, 'unknown');
});

test('keeps explicit profile lookup strict', () => {
  assert.throws(() => assessRuntimeCpuCompatibility({ profileId: 'typo-profile', report: reportFor('generic') }), /Unknown CPU profile/);
});
