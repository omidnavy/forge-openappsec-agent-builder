import { readFileSync } from 'node:fs';
import { getCpuProfile } from './cpu-profiles.js';
import { validateJsonSchema } from './schema-validator.js';

const reportSchema = JSON.parse(readFileSync(new URL('../schemas/runtime-cpu-report.schema.json', import.meta.url), 'utf8'));

const AVX_STATE_FEATURES = new Set([
  'avx', 'avx2', 'f16c', 'fma', 'avx_vnni', 'avxvnniint8',
  'avxvnniint16', 'avxneconvert', 'avx_ne_convert', 'avx_ifma',
  'avxifma', 'avx10_1', 'avx10_2', 'avx_vnni_int8', 'avx_vnni_int16',
]);
const AVX512_STATE_MASK = 0xe7n;
const AVX_STATE_MASK = 0x7n;
const AMX_STATE_MASK = (1n << 17n) | (1n << 18n);

function unknown(reason) {
  return { status: 'unknown', compatible: false, reason, checked_logical_cpus: 0, failures: [] };
}

function requiredXcr0Mask(features) {
  let mask = 0n;
  if (features.some((feature) => AVX_STATE_FEATURES.has(feature))) mask |= AVX_STATE_MASK;
  if (features.some((feature) => feature.startsWith('avx512'))) mask |= AVX512_STATE_MASK;
  if (features.some((feature) => feature.startsWith('amx_'))) mask |= AMX_STATE_MASK;
  return mask;
}

function hasMask(value, mask) {
  return (value & mask) === mask;
}

/**
 * Assess a complete per-logical-CPU runtime capability report against a Forge
 * CPU profile. The report must come from a trusted native probe; compiler
 * target acceptance is not a substitute for CPUID/XCR0 evidence.
 */
export function assessRuntimeCpuCompatibility({ profileId, report }) {
  const profile = getCpuProfile(profileId);
  const schemaValidation = validateJsonSchema(report, reportSchema);
  if (!schemaValidation.valid) {
    return unknown(`Invalid runtime CPU report: ${schemaValidation.errors.join('; ')}`);
  }
  if (report.coverage !== 'all-process-available-logical-cpus') {
    return unknown('The report must cover every process-available logical CPU');
  }
  const declaredIds = [...report.available_cpu_ids].sort((a, b) => a - b);
  const observedIds = report.cpus.map((cpu) => cpu.logical_id).sort((a, b) => a - b);
  if (declaredIds.length !== observedIds.length ||
      declaredIds.some((id, index) => id !== observedIds[index])) {
    return unknown('The report CPU records do not exactly match the declared process-available logical CPU set');
  }

  const failures = [];
  const requiredFeatures = profile.minimum_features;
  const xcr0Mask = requiredXcr0Mask(requiredFeatures);
  const requiresAmx = requiredFeatures.some((feature) => feature.startsWith('amx_'));

  for (const cpu of report.cpus) {
    const features = new Set(cpu.features);
    const missingFeatures = requiredFeatures.filter((feature) => !features.has(feature));
    if (missingFeatures.length) {
      failures.push({ logical_id: cpu.logical_id, reason: 'missing-cpu-features', missing_features: missingFeatures });
    }
    if (profile.vendor && cpu.vendor !== profile.vendor) {
      failures.push({ logical_id: cpu.logical_id, reason: 'cpu-vendor-mismatch', expected: profile.vendor, actual: cpu.vendor });
    }
    if (xcr0Mask !== 0n) {
      const xcr0 = BigInt(cpu.xcr0);
      if (!hasMask(xcr0, xcr0Mask)) {
        failures.push({
          logical_id: cpu.logical_id,
          reason: 'os-state-not-enabled',
          required_xcr0_mask: '0x' + xcr0Mask.toString(16),
          actual_xcr0: cpu.xcr0,
        });
      }
    }
    if (requiresAmx && typeof cpu.amx_tile_permission !== 'boolean') {
      return unknown('AMX profiles require per-CPU Linux AMX tile permission evidence');
    }
    if (requiresAmx && cpu.amx_tile_permission !== true) {
      failures.push({ logical_id: cpu.logical_id, reason: 'amx-tile-permission-not-enabled' });
    }
  }

  return {
    status: failures.length ? 'incompatible' : 'compatible',
    compatible: failures.length === 0,
    profile: profile.id,
    architecture: 'x86_64',
    checked_logical_cpus: report.cpus.length,
    required_features: [...requiredFeatures],
    required_xcr0_mask: '0x' + xcr0Mask.toString(16),
    failures,
  };
}
