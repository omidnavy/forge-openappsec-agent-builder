import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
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

/**
 * Resolve a detected or requested CPU profile conservatively. Unknown hardware
 * names fall back to the portable generic baseline; explicit lookups through
 * getCpuProfile remain strict so misspelled build selections are not hidden.
 */
export function resolveCpuProfile(profileId) {
  const canonicalId = aliases.get(profileId) || profileId;
  return profilesById.get(canonicalId) || profilesById.get('generic');
}

export function resolveToolchainTarget(profileId, toolchain) {
  const profile = getCpuProfile(profileId);
  const target = profile.toolchains[toolchain];
  if (!target) throw new Error(`CPU profile "${profile.id}" has no declared ${toolchain} mapping`);
  return { profile: profile.id, toolchain, ...target };
}

/**
 * Compile a tiny translation unit to prove that this installed compiler accepts
 * the declared target flags. This is a capability check, not a CPU runtime check.
 */
export function probeCompilerTarget(profileId, toolchain, binary) {
  if (!['gcc', 'clang', 'rust'].includes(toolchain)) {
    throw new Error(`Executable target probing is not implemented for ${toolchain}`);
  }
  const target = resolveToolchainTarget(profileId, toolchain);
  const executable = binary || ({ gcc: 'gcc', clang: 'clang', rust: 'rustc' })[toolchain];
  const languages = toolchain === 'rust' ? ['rust'] : ['c', 'c++'];
  const checks = languages.map((language) => {
    const args = language === 'rust'
      ? [...target.args, '--target', 'x86_64-unknown-linux-gnu', '--emit=metadata', '-o', join(tmpdir(), `forge-rust-probe-${process.pid}-${profileId}.rmeta`), '-']
      : [...target.args, '-x', language, '-fsyntax-only', '-'];
    const source = language === 'rust'
      ? 'fn main() {}\n'
      : language === 'c++' ? 'int main() { return 0; }\n' : 'int main(void) { return 0; }\n';
    const result = spawnSync(executable, args, { input: source, encoding: 'utf8', timeout: 10000 });
    return {
      language,
      supported: !result.error && result.status === 0,
      ...(result.error ? { error: result.error.message } : result.status === 0 ? {} : { error: (result.stderr || result.stdout || `compiler exited ${result.status}`).trim() }),
    };
  });
  return {
    supported: checks.every((check) => check.supported),
    profile: target.profile,
    toolchain,
    target: target.target,
    args: [...target.args],
    checks,
  };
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
