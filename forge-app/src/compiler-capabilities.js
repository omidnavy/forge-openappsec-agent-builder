import { resolveToolchainTarget } from './cpu-profiles.js';

/**
 * Evaluate a compiler probe report against the exact target mapping and
 * compiler version selected for the current build. A missing or stale report
 * is unknown, never an implicit success or fallback.
 */
export function assessCompilerCapability({ report, profileId, toolchain, compilerVersion }) {
  const target = resolveToolchainTarget(profileId, toolchain);
  if (!report || !Array.isArray(report.results)) {
    return { status: 'unknown', profile: target.profile, toolchain, reason: 'No valid compiler capability report is available' };
  }

  const result = report.results.find((entry) => entry.profile === target.profile && entry.toolchain === toolchain);
  if (!result) {
    return { status: 'unknown', profile: target.profile, toolchain, reason: 'No probe result exists for this profile and toolchain' };
  }
  if (!compilerVersion || result.compiler_version !== compilerVersion) {
    return {
      status: 'unknown',
      profile: target.profile,
      toolchain,
      reason: 'Compiler version does not match the probed compiler',
      expectedCompilerVersion: compilerVersion || null,
      probedCompilerVersion: result.compiler_version || null,
    };
  }
  if (result.target !== target.target || JSON.stringify(result.args) !== JSON.stringify(target.args)) {
    return { status: 'unknown', profile: target.profile, toolchain, reason: 'The current compiler target mapping differs from the probed mapping' };
  }
  if (!Array.isArray(result.checks) || result.checks.length === 0 || result.checks.some((check) => typeof check.supported !== 'boolean')) {
    return { status: 'unknown', profile: target.profile, toolchain, reason: 'Probe result is missing valid per-language checks' };
  }

  const verified = result.checks.every((check) => check.supported);
  if (result.supported !== verified) {
    return { status: 'unknown', profile: target.profile, toolchain, reason: 'Probe summary does not match its per-language checks' };
  }
  return {
    status: verified ? 'supported' : 'unsupported',
    profile: target.profile,
    toolchain,
    compilerVersion,
    target: target.target,
    args: [...target.args],
    checks: result.checks.map((check) => ({ ...check })),
  };
}
