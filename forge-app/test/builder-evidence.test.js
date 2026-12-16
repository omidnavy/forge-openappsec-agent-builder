import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectBuildkitBuilderEvidence,
  normalizeBuilderConfiguration,
} from '../src/builder-evidence.js';

function fakeRunner(outputs) {
  const calls = [];
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const key = command + ' ' + args.join(' ');
    const output = outputs[key];
    if (!output) return { status: 1, stdout: '', stderr: 'unexpected command: ' + key };
    return { status: 0, stdout: output, stderr: '' };
  };
  return { calls, spawnSyncImpl };
}

function buildxInspection(name = 'forge-builder-a', lastActivity = '2026-12-16 10:00:00') {
  return [
    'Name:          ' + name,
    'Driver:        docker-container',
    'Last Activity: ' + lastActivity,
    '',
    'Nodes:',
    '  Name:           ' + name + '0',
    '  Endpoint:       unix:///var/run/docker.sock',
    '  Driver Options: image="moby/buildkit:v0.20.2" network="host"',
    '  Status:         running',
    '  BuildKit:       v0.20.2',
    '  Platforms:      linux/amd64, linux/amd64/v2',
    '  Labels:',
    '    org.mobyproject.buildkit.worker.executor:        oci',
    '    org.mobyproject.buildkit.worker.hostname:       ' + name + '-host',
    '    org.mobyproject.buildkit.worker.snapshotter:    overlayfs',
    '  GC Policy rule#0:',
    '    All: false',
    '    Keep Duration: 48h0m0s',
  ].join('\n');
}

test('collects Buildx client, plugin, worker version, platforms and stable configuration evidence', async () => {
  const runner = fakeRunner({
    'docker --version': 'Docker version 29.0.0, build abc123',
    'docker buildx version': 'github.com/docker/buildx v0.30.0',
    'docker buildx inspect forge-builder-a': buildxInspection(),
  });
  const evidence = await collectBuildkitBuilderEvidence({
    driver: 'buildx', builder: 'forge-builder-a', spawnSyncImpl: runner.spawnSyncImpl,
  });
  assert.equal(evidence.schema_version, 1);
  assert.equal(evidence.driver, 'buildx');
  assert.equal(evidence.client_version, 'Docker version 29.0.0, build abc123');
  assert.equal(evidence.plugin_version, 'github.com/docker/buildx v0.30.0');
  assert.equal(evidence.builder_driver, 'docker-container');
  assert.deepEqual(evidence.buildkit_versions, ['v0.20.2']);
  assert.equal(evidence.worker_count, 1);
  assert.deepEqual(evidence.worker_platforms, ['linux/amd64', 'linux/amd64/v2']);
  assert.match(evidence.worker_configuration_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(runner.calls.map((call) => call.args), [
    ['--version'], ['buildx', 'version'], ['buildx', 'inspect', 'forge-builder-a'],
  ]);
  assert.ok(runner.calls.every((call) => call.options.shell === false));
});

test('excludes volatile builder and worker names, status and last activity from the configuration fingerprint', async () => {
  const first = fakeRunner({
    'docker --version': 'Docker version 29.0.0',
    'docker buildx version': 'buildx v0.30.0',
    'docker buildx inspect forge-builder-a': buildxInspection('forge-builder-a', '2026-12-16 10:00:00'),
  });
  const second = fakeRunner({
    'docker --version': 'Docker version 29.0.0',
    'docker buildx version': 'buildx v0.30.0',
    'docker buildx inspect forge-builder-b': buildxInspection('forge-builder-b', '2026-12-16 11:00:00').replace('Status:         running', 'Status:         stopped'),
  });
  const a = await collectBuildkitBuilderEvidence({ driver: 'buildx', builder: 'forge-builder-a', spawnSyncImpl: first.spawnSyncImpl });
  const b = await collectBuildkitBuilderEvidence({ driver: 'buildx', builder: 'forge-builder-b', spawnSyncImpl: second.spawnSyncImpl });
  assert.equal(a.worker_configuration_sha256, b.worker_configuration_sha256);
});

test('changes the configuration fingerprint when BuildKit worker settings change', () => {
  const a = normalizeBuilderConfiguration(buildxInspection());
  const b = normalizeBuilderConfiguration(buildxInspection().replace('network="host"', 'network="bridge"'));
  assert.notEqual(a, b);
});

test('redacts endpoint user-info and secret-like driver option values before fingerprinting', () => {
  const normalized = normalizeBuilderConfiguration(
    'Endpoint: tcp://user:password@builder.example:1234\nDriver Options: env.GITHUB_TOKEN=secret-value'
  );
  assert.equal(normalized.includes('user:password'), false);
  assert.equal(normalized.includes('secret-value'), false);
  assert.ok(normalized.includes('[redacted]'));
});

test('collects buildctl client and worker metadata without exposing volatile worker identity', async () => {
  const workerOutput = [
    'ID:             one-worker-id',
    'Platforms:      linux/amd64',
    'BuildKit:       github.com/moby/buildkit v0.20.2 abcdef',
    'Labels:',
    '  org.mobyproject.buildkit.worker.executor:      oci',
    '  org.mobyproject.buildkit.worker.hostname:      runner-a',
    '  org.mobyproject.buildkit.worker.snapshotter:   overlayfs',
    'GC Policy rule#0:',
    '  All: false',
    '  Keep duration: 48h0m0s',
  ].join('\n');
  const runner = fakeRunner({
    'buildctl --version': 'buildctl github.com/moby/buildkit v0.20.2',
    'buildctl debug workers --verbose': workerOutput,
  });
  const evidence = await collectBuildkitBuilderEvidence({ driver: 'buildctl', spawnSyncImpl: runner.spawnSyncImpl });
  assert.equal(evidence.client_version, 'buildctl github.com/moby/buildkit v0.20.2');
  assert.equal(evidence.plugin_version, null);
  assert.equal(evidence.builder_driver, 'buildctl');
  assert.deepEqual(evidence.buildkit_versions, ['github.com/moby/buildkit v0.20.2 abcdef']);
  assert.equal(evidence.worker_count, 1);
  assert.deepEqual(evidence.worker_platforms, ['linux/amd64']);
  assert.match(evidence.worker_configuration_sha256, /^[a-f0-9]{64}$/);
});

test('fails closed when the builder cannot report a BuildKit version, worker or platform', async () => {
  const noVersion = fakeRunner({
    'docker --version': 'Docker version 29.0.0',
    'docker buildx version': 'buildx v0.30.0',
    'docker buildx inspect empty': 'Name: empty\nDriver: docker-container\nNodes:\n',
  });
  await assert.rejects(
    collectBuildkitBuilderEvidence({ driver: 'buildx', builder: 'empty', spawnSyncImpl: noVersion.spawnSyncImpl }),
    /did not report a worker BuildKit version/
  );
  const failed = fakeRunner({});
  await assert.rejects(
    collectBuildkitBuilderEvidence({ driver: 'buildx', spawnSyncImpl: failed.spawnSyncImpl }),
    /inspection failed/
  );
});

test('rejects invalid driver and unsafe Buildx builder names', async () => {
  await assert.rejects(collectBuildkitBuilderEvidence({ driver: 'other' }), /Unsupported BuildKit driver/);
  await assert.rejects(collectBuildkitBuilderEvidence({ driver: 'buildctl', builder: 'unsafe name' }), /valid builder name/);
});
