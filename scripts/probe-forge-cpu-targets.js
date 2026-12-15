import { writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { listCpuProfiles, probeCompilerTarget } from '../forge-app/src/cpu-profiles.js';

function version(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5000 });
  return result.status === 0 ? (result.stdout || result.stderr).trim().split('\n')[0] : 'unavailable';
}

const compilers = {
  gcc: { binary: 'gcc', version: version('gcc', ['--version']) },
  clang: { binary: 'clang', version: version('clang', ['--version']) },
  rust: { binary: 'rustc', version: version('rustc', ['--version']) },
};
const results = [];
for (const profile of listCpuProfiles()) {
  for (const [toolchain, compiler] of Object.entries(compilers)) {
    const probe = probeCompilerTarget(profile.id, toolchain, compiler.binary);
    results.push({
      profile: profile.id,
      vendor: profile.vendor || null,
      toolchain,
      compiler_version: compiler.version,
      target: probe.target,
      args: probe.args,
      supported: probe.supported,
      checks: probe.checks,
    });
    const status = probe.supported ? 'SUPPORTED' : 'UNSUPPORTED';
    process.stdout.write(`${status.padEnd(11)} ${profile.id.padEnd(18)} ${toolchain}\n`);
  }
}
const summary = Object.fromEntries(Object.keys(compilers).map((toolchain) => {
  const entries = results.filter((item) => item.toolchain === toolchain);
  return [toolchain, {
    compiler_version: compilers[toolchain].version,
    supported: entries.filter((item) => item.supported).length,
    unsupported: entries.filter((item) => !item.supported).length,
  }];
}));
const report = {
  source_snapshot: process.env.GITHUB_SHA || 'local',
  generated_at: new Date().toISOString(),
  profile_count: listCpuProfiles().length,
  summary,
  results,
};
await writeFile('compiler-capabilities.json', `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`\nCapability report written: compiler-capabilities.json\n`);
process.stdout.write('Compiler acceptance is not a hardware-compatibility guarantee.\n');
