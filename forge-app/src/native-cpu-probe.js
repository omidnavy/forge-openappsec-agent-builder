import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateJsonSchema } from './schema-validator.js';
import { readFileSync } from 'node:fs';

const reportSchema = JSON.parse(readFileSync(new URL('../schemas/runtime-cpu-report.schema.json', import.meta.url), 'utf8'));

const KERNEL_FLAG_ALIASES = new Map([
  ['pni', 'sse3'],
  ['abm', 'lzcnt'],
  ['sha_ni', 'sha'],
  ['avx512_vnni', 'avx512vnni'],
  ['avx512_bf16', 'avx512bf16'],
  ['avx512_vbmi', 'avx512vbmi'],
  ['avx512_vbmi2', 'avx512vbmi2'],
  ['avx512_bitalg', 'avx512bitalg'],
  ['avx512_vpopcntdq', 'avx512vpopcntdq'],
  ['avx512_vp2intersect', 'avx512vp2intersect'],
  ['avx_vnni_int8', 'avxvnniint8'],
  ['avx_vnni_int16', 'avxvnniint16'],
  ['avx_ifma', 'avxifma'],
  ['avx_ne_convert', 'avxneconvert'],
]);

export function normalizeLinuxCpuFeatures(flagText) {
  if (typeof flagText !== 'string') {
    throw new TypeError('Linux CPU feature flags must be a string');
  }
  const features = new Set(flagText.trim().split(/\s+/).filter(Boolean));
  for (const [kernelName, forgeName] of KERNEL_FLAG_ALIASES) {
    if (features.has(kernelName)) features.add(forgeName);
  }
  return [...features].sort();
}

function parseProcCpuInfo(source) {
  const records = new Map();
  for (const block of source.trim().split(/\n\s*\n/)) {
    const fields = new Map();
    for (const line of block.split('\n')) {
      const match = line.match(/^\s*([^:]+)\s*:\s*(.*?)\s*$/);
      if (match) fields.set(match[1].trim(), match[2]);
    }
    const id = Number(fields.get('processor'));
    if (!Number.isSafeInteger(id) || id < 0) continue;
    const vendorId = fields.get('vendor_id');
    const vendor = vendorId === 'GenuineIntel' ? 'intel' : vendorId === 'AuthenticAMD' ? 'amd' : null;
    const flagText = fields.get('flags');
    if (!vendor || typeof flagText !== 'string') {
      throw new Error(`CPU ${id} has an unsupported vendor or missing kernel feature flags`);
    }
    if (records.has(id)) throw new Error(`Duplicate /proc/cpuinfo record for logical CPU ${id}`);
    records.set(id, { logical_id: id, vendor, features: normalizeLinuxCpuFeatures(flagText) });
  }
  return records;
}

export async function collectRuntimeCpuReport({ repositoryRoot, compiler = process.env.CC || 'cc' }) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Native CPU probing currently requires Linux x86-64');
  }
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'forge-cpu-probe-'));
  const helperSource = resolve(repositoryRoot, 'forge-app/scripts/native-cpu-probe.c');
  const helperBinary = join(temporaryDirectory, 'forge-native-cpu-probe');
  try {
    const compile = spawnSync(compiler, ['-std=c11', '-O2', '-Wall', '-Wextra', '-pthread', helperSource, '-o', helperBinary], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    if (compile.error || compile.status !== 0) {
      throw new Error(`Could not compile native CPU probe with ${compiler}: ${compile.error?.message || compile.stderr || `exit ${compile.status}`}`);
    }
    const probe = spawnSync(helperBinary, [], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (probe.error || probe.status !== 0) {
      throw new Error(`Native CPU probe failed: ${probe.error?.message || probe.stderr || `exit ${probe.status}`}`);
    }
    let nativeRecords;
    try { nativeRecords = JSON.parse(probe.stdout); }
    catch { throw new Error('Native CPU probe returned invalid JSON'); }
    if (!Array.isArray(nativeRecords) || nativeRecords.length === 0) {
      throw new Error('Native CPU probe returned no process-available logical CPUs');
    }
    const procRecords = parseProcCpuInfo(await readFile('/proc/cpuinfo', 'utf8'));
    const availableCpuIds = nativeRecords.map((cpu) => cpu.logical_id);
    if (new Set(availableCpuIds).size !== availableCpuIds.length ||
        availableCpuIds.some((id) => !Number.isSafeInteger(id) || id < 0)) {
      throw new Error('Native CPU probe returned duplicate or invalid logical CPU IDs');
    }
    const cpus = nativeRecords.map((native) => {
      const proc = procRecords.get(native.logical_id);
      if (!proc) throw new Error(`Process-available logical CPU ${native.logical_id} has no /proc/cpuinfo record`);
      if (typeof native.xcr0 !== 'string' || !/^0x[0-9a-f]+$/i.test(native.xcr0) ||
          typeof native.amx_tile_permission !== 'boolean') {
        throw new Error(`Native CPU probe returned incomplete OS-state evidence for logical CPU ${native.logical_id}`);
      }
      const features = new Set(proc.features);
      if (BigInt(native.xcr0) !== 0n) features.add('osxsave');
      return { ...proc, features: [...features], xcr0: native.xcr0, amx_tile_permission: native.amx_tile_permission };
    });
    const report = {
      schema_version: 1,
      architecture: 'x86_64',
      coverage: 'all-process-available-logical-cpus',
      available_cpu_ids: [...availableCpuIds].sort((a, b) => a - b),
      cpus: cpus.sort((a, b) => a.logical_id - b.logical_id),
    };
    const validation = validateJsonSchema(report, reportSchema);
    if (!validation.valid) throw new Error(`Collected report failed its schema: ${validation.errors.join('; ')}`);
    return report;
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
