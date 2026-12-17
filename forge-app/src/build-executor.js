import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { createArtifactManifest } from './artifact-manifest.js';
import { createBuildContextSnapshot } from './containerfile-generator.js';
import { createBuildKitInvocation, executeBuildKitInvocation, resolveArtifactBuildIdentity } from './buildkit-adapter.js';
import { createJobScheduler } from './job-scheduler.js';
import { getJob, isTerminalJobState } from './job-store.js';

function keyOf(product, version) {
  return JSON.stringify([product, version]);
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

async function waitForTerminalJob(storeDirectory, jobId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const job = await getJob({ storeDirectory, jobId });
    if (isTerminalJobState(job.state)) return job;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  } while (Date.now() < deadline);
  const last = await getJob({ storeDirectory, jobId });
  if (isTerminalJobState(last.state)) return last;
  throw new Error('Timed out waiting for failed Forge build job to become terminal: ' + jobId);
}

/** Run only dependency-ready nodes; independent providers may run concurrently. */
export async function executeBuildPlan({
  plan,
  catalogue,
  outputDirectory,
  storeDirectory = join(resolve(outputDirectory), 'jobs'),
  concurrency = 1,
  driver = 'buildctl',
  builder = null,
  builderEvidence = null,
  createSnapshotImpl = createBuildContextSnapshot,
  createInvocationImpl = createBuildKitInvocation,
  executeInvocationImpl = executeBuildKitInvocation,
  createArtifactManifestImpl = createArtifactManifest,
  writeFileImpl = writeFile,
  schedulerImpl = createJobScheduler,
}) {
  if (!plan || plan.status !== 'ready' || !Array.isArray(plan.build_order) || plan.build_order.length === 0) {
    throw new Error('Build execution requires a ready, non-empty Forge build plan');
  }
  if (!catalogue || !Array.isArray(catalogue.products) || typeof catalogue.root !== 'string') {
    throw new Error('Build execution requires a loaded product catalogue');
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error('Forge build concurrency must be an integer from 1 to 64');
  }
  if (!['buildctl', 'buildx'].includes(driver)) throw new Error('Unsupported BuildKit driver: ' + driver);
  if (builder !== null && (driver !== 'buildx' || typeof builder !== 'string')) {
    throw new Error('A named builder is supported only with the buildx driver');
  }
  if (typeof storeDirectory !== 'string' || storeDirectory.length === 0) {
    throw new Error('A Forge job store directory is required');
  }

  const outputRoot = resolve(outputDirectory);
  const jobStoreDirectory = resolve(storeDirectory);
  const contextParent = join(outputRoot, 'contexts');
  const artifactDirectory = join(outputRoot, 'artifacts');
  await mkdir(contextParent, { recursive: true });
  await mkdir(artifactDirectory, { recursive: true });

  const productById = new Map(catalogue.products.map((item) => [item.id, item]));
  const nodeByKey = new Map();
  for (const node of plan.build_order) {
    const key = keyOf(node.product, node.upstream_version);
    if (nodeByKey.has(key)) throw new Error('Build plan contains a duplicate product/version node: ' + node.product + '@' + node.upstream_version);
    if (!node.build_context || !node.build_arguments) {
      throw new Error('Product ' + node.product + '@' + node.upstream_version + ' does not declare a renderable build context');
    }
    if (!['oci-image', 'provider'].includes(node.artifact_kind)) {
      throw new Error('BuildKit OCI export does not yet support artifact kind: ' + node.artifact_kind);
    }
    const aliases = new Set();
    for (const dependency of node.dependencies || []) {
      if (!plan.build_order.some((candidate) =>
        candidate.product === dependency.product && candidate.upstream_version === dependency.version)) {
        throw new Error('Build plan dependency is missing: ' + dependency.product + '@' + dependency.version);
      }
      if (typeof dependency.build_context !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(dependency.build_context)) {
        throw new Error('Dependency ' + dependency.product + '@' + dependency.version + ' must declare a build_context alias for OCI artifact handoff');
      }
      if (aliases.has(dependency.build_context)) {
        throw new Error('Duplicate dependency build_context alias on ' + node.product + ': ' + dependency.build_context);
      }
      aliases.add(dependency.build_context);
    }
    nodeByKey.set(key, node);
  }

  const recipeByKey = new Map();
  for (const [key, node] of nodeByKey) {
    const owner = productById.get(node.product);
    if (!owner || owner.status !== 'valid') throw new Error('Product is missing or invalid: ' + node.product);
    const recipe = owner.versions.find((entry) => entry.version === node.upstream_version)?.data;
    if (!recipe) throw new Error('Recipe data is missing for ' + node.product + '@' + node.upstream_version);
    recipeByKey.set(key, recipe);
  }

  const artifactRecords = new Map();
  const artifactResults = new Map();
  const completionByKey = new Map();
  const inFlight = new Map();
  const jobRefs = [];
  const completed = new Set();
  const pending = new Set(plan.build_order.map((node) => keyOf(node.product, node.upstream_version)));

  async function runNode(job, signal, reportProgress) {
    const key = keyOf(job.product, job.version);
    const node = nodeByKey.get(key);
    if (!node || node.build_identity !== job.build_identity) {
      throw new Error('Persisted job identity does not match the selected build-plan node');
    }
    const owner = productById.get(node.product);
    const recipe = recipeByKey.get(key);
    const dependencyArtifacts = {};
    for (const dependency of node.dependencies || []) {
      const artifact = artifactRecords.get(keyOf(dependency.product, dependency.version));
      if (!artifact) {
        throw new Error('Dependency artifact is not available yet: ' + dependency.product + '@' + dependency.version);
      }
      dependencyArtifacts[dependency.build_context] = artifact;
    }

    const resolvedIdentity = resolveArtifactBuildIdentity(node, dependencyArtifacts, builderEvidence);
    await reportProgress({ stage: 'context_snapshot', action: 'started' });
    const snapshot = await createSnapshotImpl({
      productRoot: resolve(catalogue.root, owner.directory),
      recipe,
      productId: owner.id,
      outputDirectory: join(contextParent, node.product + '-' + resolvedIdentity),
    });
    await writeFileImpl(
      join(snapshot.output_directory, 'forge-build-args.json'),
      JSON.stringify(node.build_arguments, null, 2) + String.fromCharCode(10),
      { flag: 'wx' },
    );
    await reportProgress({ stage: 'context_snapshot', action: 'completed' });

    const outputFile = join(artifactDirectory, node.product + '-' + resolvedIdentity + '.oci.tar');
    const layoutDirectory = join(artifactDirectory, node.product + '-' + resolvedIdentity + '.oci-layout');
    const invocation = await createInvocationImpl({
      plan, node, contextDirectory: snapshot.output_directory, outputFile,
      layoutDirectory, dependencyArtifacts, driver, builder: builder || undefined, builderEvidence,
    });
    await reportProgress({ stage: 'buildkit_build', action: 'started' });
    const result = await executeInvocationImpl(invocation, { signal });
    await reportProgress({ stage: 'buildkit_build', action: 'completed' });
    await reportProgress({ stage: 'artifact_verification', action: 'started' });
    const layout = result?.layout;
    if (!layout || !/^sha256:[a-f0-9]{64}$/.test(layout.manifest_digest || '') ||
        !/^[a-f0-9]{64}$/.test(layout.layout_digest || '') ||
        !/^[a-f0-9]{64}$/.test(layout.archive_sha256 || '') ||
        typeof layout.layout_directory !== 'string' || !layout.layout_directory) {
      throw new Error('BuildKit result is missing verified OCI layout digest evidence');
    }
    await reportProgress({ stage: 'artifact_verification', action: 'completed' });
    await reportProgress({ stage: 'artifact_manifest', action: 'started' });

    const dependencyRecords = (node.dependencies || []).map((dependency) => {
      const artifact = artifactRecords.get(keyOf(dependency.product, dependency.version));
      if (!artifact) throw new Error('Dependency artifact is not available for manifest: ' + dependency.product + '@' + dependency.version);
      return artifact;
    });
    const artifactManifest = createArtifactManifestImpl({
      node, recipe, result, driver, builder,
      dependencies: dependencyRecords,
    });
    const manifestPath = outputFile.replace(/\.oci\.tar$/, '.artifact.json');
    const manifestBytes = Buffer.from(JSON.stringify(artifactManifest, null, 2) + String.fromCharCode(10));
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    await writeFileImpl(manifestPath, manifestBytes, { flag: 'wx' });
    const checksumPath = manifestPath + '.sha256';
    await writeFileImpl(checksumPath, manifestSha256 + '  ' + basename(manifestPath) + String.fromCharCode(10), { flag: 'wx' });
    result.artifact_manifest = { path: manifestPath, sha256: manifestSha256, checksum_file: checksumPath };
    await reportProgress({ stage: 'artifact_manifest', action: 'completed' });

    const record = {
      product: node.product,
      upstream_version: node.upstream_version,
      planned_build_identity: node.build_identity,
      build_identity: result.build_identity,
      artifact_kind: node.artifact_kind,
      manifest_digest: layout.manifest_digest,
      layout_digest: layout.layout_digest,
      archive_sha256: layout.archive_sha256,
      layout_directory: layout.layout_directory,
    };
    artifactRecords.set(key, record);
    artifactResults.set(key, { product: node.product, upstream_version: node.upstream_version, artifact: result });
    return {
      manifest_digest: layout.manifest_digest,
      layout_digest: layout.layout_digest,
      archive_sha256: layout.archive_sha256,
      artifact_kind: node.artifact_kind,
    };
  }

  const scheduler = schedulerImpl({
    storeDirectory: jobStoreDirectory,
    concurrency,
    runJob: async (job, { signal, reportProgress }) => {
      const key = keyOf(job.product, job.version);
      const completion = completionByKey.get(key);
      try {
        const jobResult = await runNode(job, signal, reportProgress);
        completion?.resolve({ ok: true, key, jobId: job.id });
        return jobResult;
      } catch (error) {
        completion?.resolve({ ok: false, key, jobId: job.id, error });
        throw error;
      }
    },
  });

  async function submitNode(node) {
    const key = keyOf(node.product, node.upstream_version);
    const completion = deferred();
    completionByKey.set(key, completion);
    pending.delete(key);
    try {
      const job = await scheduler.submit({
        product: node.product,
        version: node.upstream_version,
        buildIdentity: node.build_identity,
      });
      jobRefs.push({ key, jobId: job.id, product: node.product, version: node.upstream_version });
      inFlight.set(key, { promise: completion.promise, jobId: job.id });
    } catch (error) {
      completionByKey.delete(key);
      pending.add(key);
      throw error;
    }
  }

  try {
    while (pending.size > 0) {
      const ready = plan.build_order.filter((node) => {
        const key = keyOf(node.product, node.upstream_version);
        return pending.has(key) && (node.dependencies || []).every((dependency) =>
          completed.has(keyOf(dependency.product, dependency.version)));
      });
      for (const node of ready) await submitNode(node);

      if (inFlight.size === 0) {
        throw new Error('No dependency-ready Forge build jobs remain; refusing to execute an incomplete graph');
      }
      const outcome = await Promise.race([...inFlight.values()].map((item) => item.promise));
      inFlight.delete(outcome.key);
      if (!outcome.ok) {
        await waitForTerminalJob(jobStoreDirectory, outcome.jobId);
        throw outcome.error;
      }
      completed.add(outcome.key);
    }

    await scheduler.shutdown();
    const jobs = await Promise.all(jobRefs.map(async (reference) => {
      const job = await getJob({ storeDirectory: jobStoreDirectory, jobId: reference.jobId });
      return {
        id: job.id,
        product: job.product,
        version: job.version,
        state: job.state,
        build_identity: job.build_identity,
      };
    }));
    return {
      status: 'built',
      root: plan.root,
      root_version: plan.root_version,
      concurrency,
      job_store_directory: jobStoreDirectory,
      jobs,
      build_order: plan.build_order.map((node) => artifactResults.get(keyOf(node.product, node.upstream_version))),
    };
  } catch (error) {
    try { await scheduler.shutdown({ cancelPending: true }); }
    catch (shutdownError) {
      throw new AggregateError([error, shutdownError], 'Forge build failed and scheduler shutdown also failed');
    }
    throw error;
  }
}
