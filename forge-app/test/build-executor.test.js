import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listJobs } from '../src/job-store.js';
import { executeBuildPlan } from '../src/build-executor.js';

const digest = (character) => character.repeat(64);
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-build-executor-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function buildNode(product, buildIdentity, dependencies = []) {
  return {
    product,
    upstream_version: '1.0.0',
    build_identity: buildIdentity,
    artifact_kind: 'provider',
    build_context: { context_digest: digest('a'), containerfile_sha256: digest('b') },
    build_arguments: { build_args: {} },
    dependencies,
  };
}

function testCatalogue(products, root) {
  return {
    root,
    products: products.map((id) => ({
      id,
      directory: id,
      status: 'valid',
      versions: [{ version: '1.0.0', data: { build_context: {} } }],
    })),
  };
}

function testAdapters({ onExecute }) {
  return {
    createSnapshotImpl: async ({ outputDirectory }) => ({ output_directory: outputDirectory }),
    createInvocationImpl: async ({ node, outputFile, layoutDirectory, dependencyArtifacts }) => ({
      node,
      outputFile,
      layoutDirectory,
      dependencyArtifacts,
      buildIdentity: node.build_identity,
    }),
    executeInvocationImpl: async (invocation, { signal }) => onExecute(invocation, signal),
    createArtifactManifestImpl: ({ node }) => ({ product: node.product }),
    writeFileImpl: async () => {},
  };
}

test('executes independent providers concurrently and only schedules their consumer after both succeed', async () => {
  const f = await fixture();
  try {
    const providerA = buildNode('provider-a', digest('1'));
    const providerB = buildNode('provider-b', digest('2'));
    const consumer = buildNode('consumer', digest('3'), [
      { product: 'provider-a', version: '1.0.0', build_identity: providerA.build_identity, build_context: 'provider_a' },
      { product: 'provider-b', version: '1.0.0', build_identity: providerB.build_identity, build_context: 'provider_b' },
    ]);
    const plan = { status: 'ready', root: 'consumer', root_version: '1.0.0', build_order: [providerA, providerB, consumer] };
    const catalogue = testCatalogue(['provider-a', 'provider-b', 'consumer'], f.root);
    let active = 0;
    let maximum = 0;
    const finished = [];
    const bothProvidersStarted = deferred();
    const releaseProviders = deferred();
    const executionPromise = executeBuildPlan({
      plan,
      catalogue,
      outputDirectory: join(f.root, 'out'),
      storeDirectory: join(f.root, 'jobs'),
      concurrency: 2,
      ...testAdapters({
        onExecute: async (invocation) => {
          const product = invocation.node.product;
          if (product === 'consumer') {
            assert.deepEqual(new Set(Object.keys(invocation.dependencyArtifacts)), new Set(['provider_a', 'provider_b']));
            assert.deepEqual(new Set(finished), new Set(['provider-a', 'provider-b']));
          }
          active += 1;
          maximum = Math.max(maximum, active);
          if (product === 'provider-a' || product === 'provider-b') {
            if (active === 2) bothProvidersStarted.resolve();
            await releaseProviders.promise;
          }
          active -= 1;
          finished.push(product);
          const hash = product === 'provider-a' ? digest('a') : product === 'provider-b' ? digest('b') : digest('c');
          return {
            output_file: invocation.outputFile,
            build_identity: invocation.buildIdentity,
            layout: {
              manifest_digest: 'sha256:' + hash,
              layout_digest: hash,
              archive_sha256: hash,
              layout_directory: invocation.layoutDirectory,
            },
          };
        },
      }),
    });
    await Promise.race([
      bothProvidersStarted.promise,
      delay(5000).then(() => { throw new Error('Independent provider jobs did not start concurrently'); }),
    ]);
    assert.equal(maximum, 2);
    releaseProviders.resolve();
    const execution = await executionPromise;

    assert.equal(maximum, 2);
    assert.deepEqual(execution.build_order.map((item) => item.product), ['provider-a', 'provider-b', 'consumer']);
    assert.equal(execution.jobs.length, 3);
    assert.ok(execution.jobs.every((job) => job.state === 'succeeded'));
    const stored = await listJobs({ storeDirectory: join(f.root, 'jobs') });
    assert.equal(stored.length, 3);
    assert.ok(stored.every((job) => job.state === 'succeeded'));
    const providerEvents = stored.find((job) => job.product === 'provider-a').events
      .filter((event) => event.type === 'progress');
    assert.deepEqual(providerEvents.map(({ stage, action }) => ({ stage, action })), [
      { stage: 'context_snapshot', action: 'started' },
      { stage: 'context_snapshot', action: 'completed' },
      { stage: 'buildkit_build', action: 'started' },
      { stage: 'buildkit_build', action: 'completed' },
      { stage: 'artifact_verification', action: 'started' },
      { stage: 'artifact_verification', action: 'completed' },
      { stage: 'artifact_manifest', action: 'started' },
      { stage: 'artifact_manifest', action: 'completed' },
    ]);
  } finally { await f.cleanup(); }
});

test('persists a failed node and cancels other active nodes when the DAG fails', async () => {
  const f = await fixture();
  try {
    const broken = buildNode('broken-provider', digest('d'));
    const slow = buildNode('slow-provider', digest('e'));
    const plan = { status: 'ready', root: 'broken-provider', root_version: '1.0.0', build_order: [broken, slow] };
    const catalogue = testCatalogue(['broken-provider', 'slow-provider'], f.root);
    let slowStarted = false;

    await assert.rejects(executeBuildPlan({
      plan,
      catalogue,
      outputDirectory: join(f.root, 'out'),
      storeDirectory: join(f.root, 'jobs'),
      concurrency: 2,
      ...testAdapters({
        onExecute: async (invocation, signal) => {
          if (invocation.node.product === 'broken-provider') {
            await delay(10);
            throw Object.assign(new Error('private build output must not persist'), { code: 'PROVIDER_BUILD_FAILED' });
          }
          slowStarted = true;
          return new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
          });
        },
      }),
    }), /private build output must not persist/);

    assert.equal(slowStarted, true);
    const stored = await listJobs({ storeDirectory: join(f.root, 'jobs') });
    assert.equal(stored.length, 2);
    assert.equal(stored.find((job) => job.product === 'broken-provider').state, 'failed');
    assert.equal(stored.find((job) => job.product === 'slow-provider').state, 'cancelled');
    assert.equal(JSON.stringify(stored).includes('private build output'), false);
  } finally { await f.cleanup(); }
});
