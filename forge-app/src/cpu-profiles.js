import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateManifest } from './catalogue.js';

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CATALOGUE_PATH = join(APP_ROOT, 'data', 'cpu-profiles.json');
const catalogue = JSON.parse(await readFile(CATALOGUE_PATH, 'utf8'));
const validation = validateManifest(catalogue, 'cpuProfile');
if (!validation.valid) throw new Error(`Invalid CPU profile catalogue: ${validation.errors.join('; ')}`);

const profilesById = new Map(catalogue.profiles.map((profile) => [profile.id, profile]));
const aliases = new Map();
for (const profile of catalogue.profiles) {
  for (const alias of profile.aliases || []) {
    if (profilesById.has(alias) || aliases.has(alias)) throw new Error(`Duplicate CPU profile alias: ${alias}`);
    aliases.set(alias, profile.id);
  }
}

export function listCpuProfiles() {
  return catalogue.profiles.map((profile) => ({
    id: profile.id,
    label: profile.label,
    kind: profile.kind,
    ...(profile.vendor ? { vendor: profile.vendor } : {}),
    baseline: profile.baseline,
    minimum_features: [...profile.minimum_features],
    toolchains: Object.keys(profile.toolchains),
  }));
}

export function getCpuProfile(profileId) {
  const canonicalId = aliases.get(profileId) || profileId;
  const profile = profilesById.get(canonicalId);
  if (!profile) throw new Error(`Unknown CPU profile: ${profileId}`);
  return profile;
}

export function resolveToolchainTarget(profileId, toolchain) {
  const profile = getCpuProfile(profileId);
  const target = profile.toolchains[toolchain];
  if (!target) throw new Error(`CPU profile "${profile.id}" has no declared ${toolchain} mapping`);
  return { profile: profile.id, toolchain, ...target };
}

export function getGoTargetEnvironment(profileId) {
  const target = resolveToolchainTarget(profileId, 'go');
  return {
    profile: target.profile,
    environment: { [target.environment]: target.value },
    minimumVersion: target.minimum_version,
    limitation: target.limitation,
    cgoFlags: { gcc: [...target.cgo.gcc_args], clang: [...target.cgo.clang_args] },
  };
}

export const cpuProfileArchitecture = catalogue.architecture;
