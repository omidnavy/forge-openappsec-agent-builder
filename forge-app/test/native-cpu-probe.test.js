import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { collectRuntimeCpuReport } from '../src/native-cpu-probe.js';
import { assessRuntimeCpuCompatibility } from '../src/runtime-cpu-compatibility.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('native probe collects complete process-affinity CPU and OS-state evidence', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const report = await collectRuntimeCpuReport({ repositoryRoot });
  assert.equal(report.coverage, 'all-process-available-logical-cpus');
  assert.ok(report.available_cpu_ids.length > 0);
  assert.deepEqual(report.cpus.map((cpu) => cpu.logical_id), report.available_cpu_ids);
  assert.ok(report.cpus.every((cpu) => cpu.features.length > 0 && /^0x[0-9a-f]+$/i.test(cpu.xcr0)));
  const result = assessRuntimeCpuCompatibility({ profileId: 'generic', report });
  assert.equal(result.status, 'compatible');
  assert.equal(result.checked_logical_cpus, report.available_cpu_ids.length);
});
