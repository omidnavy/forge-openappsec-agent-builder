import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { collectRuntimeCpuReport, normalizeLinuxCpuFeatures } from '../src/native-cpu-probe.js';
import { assessRuntimeCpuCompatibility } from '../src/runtime-cpu-compatibility.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('normalizes Linux kernel CPU flag aliases to Forge feature identifiers', () => {
  const features = normalizeLinuxCpuFeatures(
    'pni abm sha_ni avx512_vnni avx512_bf16 avx512_vbmi avx512_vbmi2 avx512_bitalg avx512_vpopcntdq avx512_vp2intersect avx_vnni_int8 avx_vnni_int16 avx_ifma avx_ne_convert'
  );
  for (const feature of [
    'abm', 'lzcnt', 'pni', 'sse3', 'sha_ni', 'sha',
    'avx512_vnni', 'avx512vnni', 'avx512_bf16', 'avx512bf16',
    'avx512_vbmi', 'avx512vbmi', 'avx512_vbmi2', 'avx512vbmi2',
    'avx512_bitalg', 'avx512bitalg', 'avx512_vpopcntdq', 'avx512vpopcntdq',
    'avx512_vp2intersect', 'avx512vp2intersect',
    'avx_vnni_int8', 'avxvnniint8', 'avx_vnni_int16', 'avxvnniint16',
    'avx_ifma', 'avxifma', 'avx_ne_convert', 'avxneconvert',
  ]) assert.ok(features.includes(feature), \`missing normalized feature: \${feature}\`);
  assert.deepEqual(features, [...new Set(features)].sort());
});

test('rejects non-string Linux CPU feature data', () => {
  assert.throws(() => normalizeLinuxCpuFeatures(null), /must be a string/);
});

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
