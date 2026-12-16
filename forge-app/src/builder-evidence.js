import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

function run(command, args, spawnSyncImpl) {
  const result = spawnSyncImpl(command, args, {
    encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024,
    shell: false, windowsHide: true,
  });
  if (result.error) throw new Error('Unable to inspect BuildKit builder: ' + result.error.message);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 1000);
    throw new Error('BuildKit builder inspection failed (' + command + ' ' + args.join(' ') + ')' + (detail ? ': ' + detail : ''));
  }
  const output = (result.stdout || '').trim();
  if (!output) throw new Error('BuildKit builder inspection returned no output: ' + command + ' ' + args.join(' '));
  return output;
}

/**
 * Remove volatile worker identity and runtime status fields, but retain
 * builder settings, endpoints, driver options, BuildKit versions, platforms,
 * labels and GC policies. Secret-like option values and endpoint user-info
 * are redacted before hashing.
 */
export function normalizeBuilderConfiguration(output) {
  if (typeof output !== 'string' || !output.trim()) throw new Error('Builder configuration output must be a non-empty string');
  const ansi = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = ansi.replace(/\r\n?/g, '\n').split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .filter((line) => !/^(?:Last Activity|Status|Name|ID):/i.test(line.trim()))
    .filter((line) => !/org\.mobyproject\.buildkit\.worker\.hostname\s*:/i.test(line))
    .map((line) => line
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
      .replace(
        /((?:password|passwd|token|secret|credential|auth|private[_-]?key)[^=:\s]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,]+)/gi,
        '$1[redacted]'
      ));
  return lines.join('\n');
}

function buildkitVersions(output) {
  return [...output.matchAll(/^\s*BuildKit(?: version)?\s*:\s*(.+?)\s*$/gim)]
    .map((match) => match[1].trim()).filter(Boolean);
}

function workerCount(output, driver) {
  if (driver === 'buildctl') return [...output.matchAll(/^\s*ID\s*:\s*\S+/gim)].length;
  const lines = output.split(/\r?\n/);
  const nodesIndex = lines.findIndex((line) => /^\s*Nodes:\s*$/i.test(line));
  if (nodesIndex < 0) return 0;
  return lines.slice(nodesIndex + 1).filter((line) => /^\s*Name\s*:\s*\S+/i.test(line)).length;
}

function workerPlatforms(output) {
  return [...new Set([...output.matchAll(/^\s*Platforms\s*:\s*(.+?)\s*$/gim)]
    .flatMap((match) => match[1].split(',').map((platform) => platform.trim()).filter(Boolean)))].sort();
}

function requireEvidenceParts({ output, driver, clientVersion, pluginVersion = null }) {
  const versions = buildkitVersions(output);
  const workers = workerCount(output, driver);
  const platforms = workerPlatforms(output);
  const normalized = normalizeBuilderConfiguration(output);
  if (!versions.length) throw new Error('BuildKit inspection did not report a worker BuildKit version; refusing an incomplete builder fingerprint');
  if (workers < 1) throw new Error('BuildKit inspection did not report any workers; refusing an incomplete builder fingerprint');
  if (!platforms.length) throw new Error('BuildKit inspection did not report worker platforms; refusing an incomplete builder fingerprint');
  if (!normalized) throw new Error('BuildKit inspection did not expose stable builder configuration');
  return {
    schema_version: 1,
    driver,
    client_version: clientVersion,
    plugin_version: pluginVersion,
    builder_driver: driver === 'buildctl' ? 'buildctl' : null,
    buildkit_versions: versions,
    worker_count: workers,
    worker_platforms: platforms,
    worker_configuration_sha256: createHash('sha256').update(normalized).digest('hex'),
  };
}

/** Inspect the selected BuildKit client and workers without bootstrapping or mutating the builder. */
export async function collectBuildkitBuilderEvidence({
  driver = 'buildctl', builder, spawnSyncImpl = spawnSync,
} = {}) {
  if (!['buildctl', 'buildx'].includes(driver)) throw new Error('Unsupported BuildKit driver: ' + driver);
  if (builder !== undefined && (driver !== 'buildx' || typeof builder !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(builder))) {
    throw new Error('A valid builder name is supported only with the buildx driver');
  }
  if (driver === 'buildctl') {
    const clientVersion = run('buildctl', ['--version'], spawnSyncImpl);
    const output = run('buildctl', ['debug', 'workers', '--verbose'], spawnSyncImpl);
    return requireEvidenceParts({ output, driver, clientVersion });
  }
  const clientVersion = run('docker', ['--version'], spawnSyncImpl);
  const pluginVersion = run('docker', ['buildx', 'version'], spawnSyncImpl);
  const inspectArgs = ['buildx', 'inspect'];
  if (builder) inspectArgs.push(builder);
  // Do not pass --bootstrap: inspection must not start or mutate a builder.
  const output = run('docker', inspectArgs, spawnSyncImpl);
  const evidence = requireEvidenceParts({ output, driver, clientVersion, pluginVersion });
  const driverMatch = output.match(/^\s*Driver\s*:\s*(\S.*?)\s*$/im);
  if (!driverMatch) throw new Error('Buildx inspection did not report its builder driver');
  evidence.builder_driver = driverMatch[1].trim();
  return evidence;
}
