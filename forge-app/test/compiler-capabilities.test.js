import test from 'node:test';
import assert from 'node:assert/strict';
import { assessCompilerCapability } from '../src/compiler-capabilities.js';
import { resolveToolchainTarget } from '../src/cpu-profiles.js';

function reportFor(profileId = 'generic', toolchain = 'gcc', compilerVersion = 'gcc (GCC) 15.2.0', checks = [{ language: 'c', supported: true }, { language: 'c++', supported: true }]) {
  const target = resolveToolchainTarget(profileId, toolchain);
  return {
    results: [{
      profile: target.profile,
      toolchain,
      compiler_version: compilerVersion,
      target: target.target,
      args: [...target.args],
      supported: checks.every((check) => check.supported),
      checks,
    }],
  };
}

test('accepts a matching successful compiler probe report', () => {
  const result = assessCompilerCapability({
    report: reportFor(),
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc (GCC) 15.2.0',
  });
  assert.equal(result.status, 'supported');
  assert.equal(result.target, 'x86-64');
  assert.deepEqual(result.args, ['-march=x86-64']);
});

test('rejects a matching compiler report when any language probe failed', () => {
  const result = assessCompilerCapability({
    report: reportFor('novalake', 'gcc', 'gcc 15.2.0', [
      { language: 'c', supported: false },
      { language: 'c++', supported: false },
    ]),
    profileId: 'novalake',
    toolchain: 'gcc',
    compilerVersion: 'gcc 15.2.0',
  });
  assert.equal(result.status, 'unsupported');
});

test('treats a compiler-version mismatch as unknown, not supported', () => {
  const result = assessCompilerCapability({
    report: reportFor(),
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc 16.1.0',
  });
  assert.equal(result.status, 'unknown');
  assert.match(result.reason, /version does not match/);
});

test('treats changed target flags as an unverified mapping', () => {
  const report = reportFor();
  report.results[0].args = ['-march=native'];
  const result = assessCompilerCapability({
    report,
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc (GCC) 15.2.0',
  });
  assert.equal(result.status, 'unknown');
  assert.match(result.reason, /mapping differs/);
});

test('treats absent or incomplete probe records as unknown', () => {
  const missing = assessCompilerCapability({
    report: { results: [] },
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc 15.2.0',
  });
  assert.equal(missing.status, 'unknown');

  const incomplete = assessCompilerCapability({
    report: reportFor('generic', 'gcc', 'gcc 15.2.0', []),
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc 15.2.0',
  });
  assert.equal(incomplete.status, 'unknown');
});

test('rejects internally inconsistent probe summaries as unknown', () => {
  const report = reportFor();
  report.results[0].supported = false;
  const result = assessCompilerCapability({
    report,
    profileId: 'generic',
    toolchain: 'gcc',
    compilerVersion: 'gcc (GCC) 15.2.0',
  });
  assert.equal(result.status, 'unknown');
  assert.match(result.reason, /does not match/);
});
