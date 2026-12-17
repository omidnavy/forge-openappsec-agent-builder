#!/usr/bin/env node

import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';
import { loadProductCatalogue } from './catalogue.js';
import { cpuProfileArchitecture, getCpuProfile, listCpuProfiles } from './cpu-profiles.js';
import { assessRuntimeCpuCompatibility } from './runtime-cpu-compatibility.js';
import { collectRuntimeCpuReport } from './native-cpu-probe.js';
import { createBuildPlan } from './build-planner.js';
import { createBuildKitInvocation, executeBuildKitInvocation, resolveArtifactBuildIdentity } from './buildkit-adapter.js';
import { collectBuildkitBuilderEvidence } from './builder-evidence.js';
import { assessCompilerCapability } from './compiler-capabilities.js';
import { resolveDependencyGraph } from './dependency-resolver.js';
import { createBuildContextSnapshot, inspectBuildContext, renderBuildArguments } from './containerfile-generator.js';
import { executeBuildPlan } from './build-executor.js';
import { getJob, listJobs, recoverInterruptedJobs, requestJobCancellation } from './job-store.js';
import { startForgeApiServer } from './api-server.js';
import { generateReferenceBuildContext } from './reference-containerfile.js';
import { buildReferenceImage } from './reference-image-builder.js';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY_ROOT = resolve(APP_ROOT, '..');
const VERSION = '0.1.0';
const MINIMUM_NODE_VERSION = [26, 15, 0];

const HELP = `Forge — System Atlas Factory build engine

Usage:
  forge [--help] [--version]
  forge doctor
  forge catalogue [--json]
  forge profiles [--json]
  forge cpu-probe --output FILE
  forge cpu-check --profile PROFILE --report FILE
  forge context --product ID [--version VERSION] --output DIRECTORY
  forge generate [--product ID] [--cpu-profile PROFILE] --output DIRECTORY
  forge image --context DIRECTORY --tag IMAGE[:TAG] [--engine podman|buildx] [--platform linux/amd64] [--build-contexts FILE] [--build-arg NAME=VALUE ...] [--target STAGE] [--push | --oci-archive FILE]
  forge render --product ID --cpu-profile PROFILE --toolchain gcc|clang|rust --compiler-version VERSION --compiler-report FILE --output DIRECTORY
  forge build --product ID --platform OS/ARCH --toolchain TOOLCHAIN --compiler-version VERSION --compiler-report FILE --output DIRECTORY [--driver buildctl|buildx] [--builder NAME] [--concurrency N] [--job-store DIRECTORY] [--execute]
  forge jobs list --store DIRECTORY [--json]
  forge jobs show --store DIRECTORY --id JOB_ID [--json]
  forge jobs cancel --store DIRECTORY --id JOB_ID [--json]
  forge jobs recover --store DIRECTORY [--json]
  forge serve --store DIRECTORY [--workspace DIRECTORY] [--port PORT]
  forge plan --product ID --platform OS/ARCH --toolchain gcc|clang|rust --compiler-version VERSION --compiler-report FILE [--version VERSION] [--cpu-profile PROFILE] [--include-optional]

Commands:
  doctor      Inspect the local Forge development environment
  catalogue   Inspect product manifests and legacy product directories
  profiles    List centrally defined CPU optimization profiles
  cpu-probe   Collect per-CPU CPUID flags and XCR0/AMX OS state on Linux x86-64
  cpu-check   Check a complete runtime CPU/OS-state report against a profile
  context     Inspect or snapshot a declared product build context
  generate    Create CPU-profiled copies of all references or one selected product
  image       Build, load, push or export a generated reference image (Podman default; --engine buildx selects Docker Buildx)
  render      Snapshot a context and render validated Containerfile ARG values
  build       Prepare a BuildKit OCI build; execute only with --execute
  jobs        Inspect durable build-job records or request local cancellation
  serve       Serve the authenticated, read-only local jobs HTTP API
  plan        Produce a non-executable, compatibility-checked build plan

BuildKit OCI export supports provider dependency graphs with digest-pinned named contexts; use --execute to run builds.
`;

function commandVersion(command) {
  const result = spawnSync(command[0], command.slice(1), {
    encoding: 'utf8', timeout: 3000, windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  return (result.stdout || result.stderr).trim().split('\n')[0] || 'available';
}

function compareVersions(left, right) {
  for (let index = 0; index < right.length; index += 1) {
    if (left[index] > right[index]) return 1;
    if (left[index] < right[index]) return -1;
  }
  return 0;
}

async function doctor() {
  const checks = [];
  const nodeVersion = process.versions.node.split('.').map(Number);
  const nodeSupported = compareVersions(nodeVersion, MINIMUM_NODE_VERSION) >= 0;
  checks.push({
    name: 'Node.js >= 26.15.0',
    status: nodeSupported ? 'ok' : 'fail',
    detail: `${process.version}${nodeSupported ? '' : ' (upgrade required)'}`,
  });
  try {
    await access(resolve(REPOSITORY_ROOT, 'products', 'README.md'), constants.R_OK);
    checks.push({ name: 'Forge reference catalogue', status: 'ok', detail: 'products/README.md found' });
  } catch {
    checks.push({ name: 'Forge reference catalogue', status: 'fail', detail: 'Run Forge from its source checkout' });
  }
  const builders = [['podman', ['--version']], ['buildah', ['--version']], ['docker', ['buildx', 'version']], ['buildctl', ['--version']]];
  let availableBuilders = 0;
  for (const [binary, args] of builders) {
    const detail = commandVersion([binary, ...args]);
    if (detail) availableBuilders += 1;
    const missingDetail = binary === 'podman'
      ? 'required for the default image engine; use --engine buildx when unavailable'
      : 'optional';
    checks.push({ name: `${binary} ${args.join(' ')}`.trim(), status: detail ? 'available' : 'not found', detail: detail || missingDetail });
  }
  for (const check of checks) {
    const marker = check.status === 'ok' ? 'PASS' : check.status === 'fail' ? 'FAIL' : 'INFO';
    process.stdout.write(`${marker.padEnd(5)} ${check.name}: ${check.detail}\n`);
  }
  process.stdout.write(`\nForge ${VERSION}: Podman/Buildx reference image builds; BuildKit OCI dependency handoff.\n`);
  process.stdout.write(`Detected build engines: ${availableBuilders}\n`);
  return checks.some((check) => check.status === 'fail') ? 1 : 0;
}

async function profilesCommand(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--json')) {
    process.stderr.write('Usage: forge profiles [--json]\n');
    return 2;
  }
  const profiles = listCpuProfiles();
  if (argv[0] === '--json') {
    process.stdout.write(`${JSON.stringify({ architecture: cpuProfileArchitecture, profiles }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`Forge CPU profiles (${profiles.length})\n`);
  for (const profile of profiles) process.stdout.write(`${profile.id.padEnd(12)} ${profile.label}\n`);
  process.stdout.write('Compiler target probe APIs are available for GCC, Clang and Rust; builders must run them before use. No native-host target is permitted.\n');
  return 0;
}

async function cpuProbeCommand(argv) {
  const options = parseOptions(argv);
  for (const key of Object.keys(options)) if (key !== '--output') throw new Error(`Unknown cpu-probe option: ${key}`);
  if (!options['--output']) throw new Error('Missing required cpu-probe option: --output');
  const report = await collectRuntimeCpuReport({ repositoryRoot: REPOSITORY_ROOT });
  const output = resolve(options['--output']);
  await writeFile(output, JSON.stringify(report, null, 2) + String.fromCharCode(10), { flag: 'wx' });
  process.stdout.write(JSON.stringify({
    status: 'collected',
    architecture: report.architecture,
    coverage: report.coverage,
    logical_cpus: report.available_cpu_ids.length,
    output,
  }, null, 2) + String.fromCharCode(10));
  return 0;
}

async function cpuCheckCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--profile', '--report']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown cpu-check option: ${key}`);
  for (const key of ['--profile', '--report']) if (!options[key]) throw new Error('Missing required cpu-check option: ' + key);
  const report = JSON.parse(await readFile(resolve(options['--report']), 'utf8'));
  const result = assessRuntimeCpuCompatibility({ profileId: options['--profile'], report });
  process.stdout.write(JSON.stringify(result, null, 2) + String.fromCharCode(10));
  return result.status === 'compatible' ? 0 : result.status === 'incompatible' ? 3 : 4;
}

async function catalogueCommand(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--json')) {
    process.stderr.write('Usage: forge catalogue [--json]\n');
    return 2;
  }
  const catalogue = await loadProductCatalogue();
  if (argv[0] === '--json') {
    process.stdout.write(`${JSON.stringify(catalogue, null, 2)}\n`);
    return catalogue.invalidCount ? 1 : 0;
  }
  process.stdout.write(`Forge product catalogue: ${catalogue.total} products\n`);
  process.stdout.write(`Manifest-backed: ${catalogue.manifestCount} | Legacy: ${catalogue.legacyCount} | Invalid: ${catalogue.invalidCount}\n\n`);
  for (const product of catalogue.products) {
    const versions = product.versions.length ? ` (${product.versions.length} version recipe(s))` : '';
    process.stdout.write(`${product.status.toUpperCase().padEnd(7)} ${product.id}${versions}\n`);
    for (const error of product.errors || []) process.stdout.write(`        - ${error}\n`);
    for (const version of product.versions.filter((item) => item.status === 'invalid')) {
      for (const error of version.errors) process.stdout.write(`        - ${version.version}: ${error}\n`);
    }
  }
  return catalogue.invalidCount ? 1 : 0;
}

function parseOptions(argv) {
  const options = {};
  const flags = new Set(['--include-optional', '--execute', '--json', '--push']);
  const repeatedValueOptions = new Set(['--build-arg']);
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (flags.has(key)) { options[key] = true; continue; }
    if (!key.startsWith('--') || index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
      throw new Error(`Invalid or missing value for option: ${key}`);
    }
    const value = argv[++index];
    if (repeatedValueOptions.has(key)) {
      if (!options[key]) options[key] = [];
      options[key].push(value);
      continue;
    }
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate option: ${key}`);
    options[key] = value;
  }
  return options;
}



async function serveCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--store', '--workspace', '--port']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new Error('Unknown serve option: ' + key);
  }
  if (!options['--store']) throw new Error('Missing required option: --store');
  const token = process.env.FORGE_API_TOKEN;
  if (!token) throw new Error('FORGE_API_TOKEN must contain a random URL-safe token of at least 32 characters');
  const portText = options['--port'] === undefined ? '8765' : options['--port'];
  if (!/^(0|[1-9][0-9]*)$/.test(portText) || Number(portText) > 65535) {
    throw new Error('--port must be an integer from 0 to 65535');
  }
  const server = await startForgeApiServer({
    storeDirectory: resolve(options['--store']),
    workspaceDirectory: options['--workspace'] ? resolve(options['--workspace']) : undefined,
    token,
    port: Number(portText),
  });
  const address = server.address();
  process.stdout.write('Forge authenticated jobs API listening at http://127.0.0.1:' + address.port + '\n');
  process.stdout.write('Routes: POST /v1/images, POST /v1/plans, GET /v1/jobs and GET /v1/jobs/{id}\n');

  return new Promise((resolvePromise) => {
    let stopping = false;
    const cleanup = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      server.off('error', onError);
    };
    const stop = (code) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      server.close((error) => {
        if (error) {
          process.stderr.write('Forge API shutdown failed (' + (error.code || 'UNKNOWN') + ').\n');
          resolvePromise(1);
        } else {
          resolvePromise(code);
        }
      });
    };
    const onSignal = () => stop(0);
    const onError = (error) => {
      process.stderr.write('Forge API server failed (' + (error.code || 'UNKNOWN') + ').\n');
      stop(1);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    server.on('error', onError);
  });
}

async function jobsCommand(argv) {
  const action = argv[0];
  if (!['list', 'show', 'recover', 'cancel'].includes(action)) {
    throw new Error('Usage: forge jobs list --store DIRECTORY [--json] | forge jobs show --store DIRECTORY --id JOB_ID [--json] | forge jobs cancel --store DIRECTORY --id JOB_ID [--json] | forge jobs recover --store DIRECTORY [--json]');
  }
  const options = parseOptions(argv.slice(1));
  const allowed = action === 'show' || action === 'cancel'
    ? new Set(['--store', '--id', '--json'])
    : new Set(['--store', '--json']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new Error('Unknown jobs ' + action + ' option: ' + key);
  }
  if (!options['--store']) throw new Error('Missing required option: --store');
  const storeDirectory = resolve(options['--store']);

  if (action === 'recover') {
    const result = await recoverInterruptedJobs({ storeDirectory });
    if (options['--json'] === true) {
      process.stdout.write(JSON.stringify({ status: 'recovered', ...result }, null, 2) + String.fromCharCode(10));
    } else {
      process.stdout.write('Recovered ' + result.recovered_count + ' interrupted Forge job(s).' + String.fromCharCode(10));
      for (const job of result.jobs) process.stdout.write(job.id + '  ' + job.product + '@' + job.version + '  previous stage=' + job.failure.stage + String.fromCharCode(10));
      process.stdout.write('Interrupted jobs must be resubmitted with a fresh build output directory; Forge does not resume a partial BuildKit invocation.' + String.fromCharCode(10));
    }
    return 0;
  }

  if (action === 'cancel') {
    if (!options['--id']) throw new Error('Missing required option: --id');
    const result = await requestJobCancellation({ storeDirectory, jobId: options['--id'] });
    if (options['--json'] === true) {
      process.stdout.write(JSON.stringify(result, null, 2) + String.fromCharCode(10));
    } else {
      const message = result.status === 'requested'
        ? 'Cancellation requested for Forge job '
        : result.status === 'already_requested'
          ? 'Cancellation already pending for Forge job '
          : 'Forge job is already cancelling: ';
      process.stdout.write(message + result.job_id + String.fromCharCode(10));
    }
    return 0;
  }

  if (action === 'list') {
    const jobs = await listJobs({ storeDirectory });
    if (options['--json'] === true) {
      process.stdout.write(JSON.stringify(jobs, null, 2) + String.fromCharCode(10));
      return 0;
    }
    process.stdout.write('Forge jobs: ' + jobs.length + String.fromCharCode(10));
    for (const job of jobs) {
      const stage = job.stage ? ' stage=' + job.stage : '';
      process.stdout.write(
        job.id + '  ' + job.state.padEnd(10) + '  ' +
        job.product + '@' + job.version + stage + '  updated=' + job.updated_at +
        String.fromCharCode(10)
      );
    }
    return 0;
  }

  if (!options['--id']) throw new Error('Missing required option: --id');
  const job = await getJob({ storeDirectory, jobId: options['--id'] });
  if (options['--json'] === true) {
    process.stdout.write(JSON.stringify(job, null, 2) + String.fromCharCode(10));
    return 0;
  }
  process.stdout.write('Job: ' + job.id + String.fromCharCode(10));
  process.stdout.write('State: ' + job.state + String.fromCharCode(10));
  process.stdout.write('Product: ' + job.product + '@' + job.version + String.fromCharCode(10));
  process.stdout.write('Build identity: ' + job.build_identity + String.fromCharCode(10));
  process.stdout.write('Created: ' + job.created_at + String.fromCharCode(10));
  process.stdout.write('Updated: ' + job.updated_at + String.fromCharCode(10));
  if (job.stage) process.stdout.write('Stage: ' + job.stage + String.fromCharCode(10));
  if (job.result) process.stdout.write('Result: ' + JSON.stringify(job.result) + String.fromCharCode(10));
  if (job.failure) process.stdout.write('Failure: ' + JSON.stringify(job.failure) + String.fromCharCode(10));
  process.stdout.write('Events:' + String.fromCharCode(10));
  for (const event of job.events) {
    const detail = event.type === 'state_changed'
      ? event.from + ' -> ' + event.to
      : event.type === 'progress'
        ? event.stage + ' ' + event.action
        : (event.state || '');
    process.stdout.write('  ' + event.at + '  ' + event.type + '  ' + detail + String.fromCharCode(10));
  }
  return 0;
}

async function contextCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--product', '--version', '--output']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown context option: ${key}`);
  for (const required of ['--product', '--output']) {
    if (!options[required]) throw new Error(`Missing required option: ${required}`);
  }
  const catalogue = await loadProductCatalogue();
  const owner = catalogue.products.find((item) => item.id === options['--product']);
  if (!owner || owner.status !== 'valid' || !owner.manifest) throw new Error(`Product is missing or invalid: ${options['--product']}`);
  const version = options['--version'] || owner.manifest.default_version;
  const recipe = owner.versions.find((item) => item.version === version);
  if (!recipe || recipe.status !== 'valid' || !recipe.data) throw new Error(`Recipe is missing or invalid: ${owner.id}@${version}`);
  const result = await createBuildContextSnapshot({
    productRoot: resolve(catalogue.root, owner.directory),
    recipe: recipe.data,
    productId: owner.id,
    outputDirectory: resolve(options['--output']),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}
async function generateCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--product', '--cpu-profile', '--output']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error('Unknown generate option: ' + key);
  if (!options['--output']) throw new Error('Missing required generate option: --output');

  const profile = getCpuProfile(options['--cpu-profile'] || 'generic');
  const catalogue = await loadProductCatalogue();
  const outputRoot = resolve(options['--output']);

  if (options['--product']) {
    const owner = catalogue.products.find((item) => item.id === options['--product']);
    if (!owner || owner.status === 'invalid') throw new Error('Reference product is missing or invalid: ' + options['--product']);
    const result = await generateReferenceBuildContext({
      productRoot: resolve(catalogue.root, owner.directory),
      productId: owner.id,
      profileId: profile.id,
      outputDirectory: outputRoot,
    });
    process.stdout.write(JSON.stringify(result, null, 2) + String.fromCharCode(10));
    return 0;
  }

  if (outputRoot === catalogue.root || outputRoot.startsWith(catalogue.root + sep)) {
    throw new Error('Batch generation output directory must be outside the reference products directory');
  }
  const products = [];
  const skippedWithoutContainerfile = [];
  for (const owner of catalogue.products) {
    if (owner.status === 'invalid') continue;
    try {
      const info = await lstat(join(catalogue.root, owner.directory, 'Containerfile'));
      if (!info.isFile() || info.isSymbolicLink()) {
        skippedWithoutContainerfile.push(owner.id);
        continue;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      skippedWithoutContainerfile.push(owner.id);
      continue;
    }
    products.push(owner);
  }
  if (products.length === 0) throw new Error('The reference catalogue has no valid Containerfiles to generate');
  const results = [];
  for (const owner of products) {
    results.push(await generateReferenceBuildContext({
      productRoot: resolve(catalogue.root, owner.directory),
      productId: owner.id,
      profileId: profile.id,
      outputDirectory: resolve(outputRoot, owner.id),
    }));
  }
  const summary = {
    cpu_profile: profile.id,
    output_directory: outputRoot,
    total: results.length,
    skipped_invalid: catalogue.products.filter((item) => item.status === 'invalid').map((item) => item.id),
    skipped_without_containerfile: skippedWithoutContainerfile,
    generated: results,
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + String.fromCharCode(10));
  return 0;
}

async function imageCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--context', '--tag', '--engine', '--platform', '--build-contexts', '--build-arg', '--target', '--push', '--oci-archive']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error('Unknown image option: ' + key);
  for (const key of ['--context', '--tag']) if (!options[key]) throw new Error('Missing required image option: ' + key);
  let buildContexts = {};
  if (options['--build-contexts']) {
    buildContexts = JSON.parse(await readFile(resolve(options['--build-contexts']), 'utf8'));
  }
  const result = await buildReferenceImage({
    contextDirectory: resolve(options['--context']),
    tag: options['--tag'],
    engine: options['--engine'] || 'podman',
    platform: options['--platform'] || 'linux/amd64',
    buildContexts,
    buildArgs: options['--build-arg'] || [],
    target: options['--target'],
    push: options['--push'] === true,
    ociArchive: options['--oci-archive'],
    cwd: process.cwd(),
  });
  process.stdout.write(JSON.stringify(result, null, 2) + String.fromCharCode(10));
  return 0;
}

async function renderCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--product', '--version', '--cpu-profile', '--toolchain', '--compiler-version', '--compiler-report', '--output']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown render option: ${key}`);
  for (const key of ['--product', '--toolchain', '--compiler-version', '--compiler-report', '--output']) if (!options[key]) throw new Error(`Missing required option: ${key}`);
  const profile = getCpuProfile(options['--cpu-profile'] || 'generic');
  const compilerReport = JSON.parse(await readFile(resolve(options['--compiler-report']), 'utf8'));
  const capability = assessCompilerCapability({ report: compilerReport, profileId: profile.id, toolchain: options['--toolchain'], compilerVersion: options['--compiler-version'] });
  if (capability.status !== 'supported') throw new Error(`Compiler capability ${capability.status}: ${capability.reason || 'target is unsupported'}`);
  const catalogue = await loadProductCatalogue();
  const owner = catalogue.products.find((item) => item.id === options['--product']);
  if (!owner || owner.status !== 'valid' || !owner.manifest) throw new Error(`Product is missing or invalid: ${options['--product']}`);
  const version = options['--version'] || owner.manifest.default_version;
  const recipeEntry = owner.versions.find((item) => item.version === version);
  if (!recipeEntry || recipeEntry.status !== 'valid' || !recipeEntry.data) throw new Error(`Recipe is missing or invalid: ${owner.id}@${version}`);
  const allowedProfiles = recipeEntry.data.cpu_profiles || owner.manifest.cpu_profiles || ['generic'];
  if (!allowedProfiles.includes(profile.id)) throw new Error(`Product ${owner.id}@${version} does not declare CPU profile ${profile.id}`);
  const productRoot = resolve(catalogue.root, owner.directory);
  const evidence = await inspectBuildContext({ productRoot, recipe: recipeEntry.data, productId: owner.id });
  const rendered = renderBuildArguments({ recipe: recipeEntry.data, profileId: profile.id, toolchain: options['--toolchain'], compilerArgs: capability.args, compilerTarget: capability.target, contextEvidence: evidence });
  const snapshot = await createBuildContextSnapshot({ productRoot, recipe: recipeEntry.data, productId: owner.id, outputDirectory: resolve(options['--output']) });
  await writeFile(join(snapshot.output_directory, 'forge-build-args.json'), JSON.stringify(rendered, null, 2) + String.fromCharCode(10), { flag: 'wx' });
  process.stdout.write(JSON.stringify({ ...rendered, output_directory: snapshot.output_directory }, null, 2) + String.fromCharCode(10));
  return 0;
}
async function buildCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--product', '--version', '--platform', '--cpu-profile', '--toolchain', '--compiler-version', '--compiler-report', '--include-optional', '--driver', '--builder', '--concurrency', '--job-store', '--output', '--execute']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error('Unknown build option: ' + key);
  for (const key of ['--product', '--platform', '--toolchain', '--compiler-version', '--compiler-report', '--output']) if (!options[key]) throw new Error('Missing required option: ' + key);
  const driver = options['--driver'] || 'buildctl';
  if (!['buildctl', 'buildx'].includes(driver)) throw new Error('Unsupported BuildKit driver: ' + driver);
  if (options['--builder'] && driver !== 'buildx') throw new Error('--builder is supported only with --driver buildx');
  const concurrencyText = options['--concurrency'] || '1';
  if (!/^[1-9][0-9]*$/.test(concurrencyText)) throw new Error('--concurrency must be an integer from 1 to 64');
  const concurrency = Number(concurrencyText);
  if (!Number.isSafeInteger(concurrency) || concurrency > 64) throw new Error('--concurrency must be an integer from 1 to 64');
  if (options['--job-store'] && options['--execute'] !== true) throw new Error('--job-store requires --execute');
  const compilerReport = JSON.parse(await readFile(resolve(options['--compiler-report']), 'utf8'));
  const catalogue = await loadProductCatalogue();
  const includeOptional = options['--include-optional'] === true;
  const graph = resolveDependencyGraph({ catalogue, product: options['--product'], version: options['--version'], includeOptional });
  const buildContextDigests = new Map();
  const productById = new Map(catalogue.products.map((item) => [item.id, item]));
  for (const item of graph.nodes) {
    const owner = productById.get(item.product);
    const recipe = owner.versions.find((entry) => entry.version === item.version)?.data;
    if (recipe?.build_context) buildContextDigests.set(item.key, await inspectBuildContext({ productRoot: resolve(catalogue.root, owner.directory), recipe, productId: owner.id }));
  }
  const plan = createBuildPlan({ catalogue, product: options['--product'], version: options['--version'], platform: options['--platform'], cpuProfile: options['--cpu-profile'], toolchain: options['--toolchain'], compilerVersion: options['--compiler-version'], compilerReport, buildContextDigests, includeOptional });
  if (plan.status !== 'ready') throw new Error('Build plan is provisional; refusing to prepare a builder invocation');
  const builderEvidence = options['--execute'] === true
    ? await collectBuildkitBuilderEvidence({ driver, builder: options['--builder'] })
    : null;
  for (const node of plan.build_order) {
    if (!node.build_context || !node.build_arguments) throw new Error('Product ' + node.product + '@' + node.upstream_version + ' does not yet declare a renderable build context');
    if (!['oci-image', 'provider'].includes(node.artifact_kind)) throw new Error('BuildKit OCI export does not yet support artifact kind: ' + node.artifact_kind);
    const aliases = new Set();
    for (const dependency of node.dependencies || []) {
      if (typeof dependency.build_context !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(dependency.build_context)) {
        throw new Error('Dependency ' + dependency.product + '@' + dependency.version + ' must declare a build_context alias for OCI artifact handoff');
      }
      if (aliases.has(dependency.build_context)) throw new Error('Duplicate dependency build_context alias on ' + node.product + ': ' + dependency.build_context);
      aliases.add(dependency.build_context);
    }
  }

  const outputRoot = resolve(options['--output']);
  const contextParent = join(outputRoot, 'contexts');
  const artifactDirectory = join(outputRoot, 'artifacts');
  await mkdir(contextParent, { recursive: true });
  await mkdir(artifactDirectory, { recursive: true });

  if (options['--execute'] !== true && plan.build_order.length > 1) {
    process.stdout.write(JSON.stringify({
      status: 'prepared-sequence',
      root: plan.root,
      root_version: plan.root_version,
      driver,
      build_order: plan.build_order.map((node) => ({
        product: node.product,
        upstream_version: node.upstream_version,
        planned_build_identity: node.build_identity,
        artifact_kind: node.artifact_kind,
        dependencies: (node.dependencies || []).map((dependency) => ({
          product: dependency.product,
          version: dependency.version,
          build_context: dependency.build_context,
          planned_build_identity: dependency.build_identity,
        })),
      })),
      execute_hint: 'Add --execute to build dependencies in order, verify each OCI artifact, and hand it to its consumer by digest-pinned named context.',
    }, null, 2) + String.fromCharCode(10));
    return 0;
  }

  if (options['--execute'] !== true) {
    const node = plan.build_order[0];
    const owner = productById.get(node.product);
    const recipe = owner.versions.find((entry) => entry.version === node.upstream_version)?.data;
    const dependencyArtifacts = {};
    const resolvedIdentity = resolveArtifactBuildIdentity(node, dependencyArtifacts, builderEvidence);
    const snapshot = await createBuildContextSnapshot({
      productRoot: resolve(catalogue.root, owner.directory),
      recipe,
      productId: owner.id,
      outputDirectory: join(contextParent, node.product + '-' + resolvedIdentity),
    });
    await writeFile(join(snapshot.output_directory, 'forge-build-args.json'), JSON.stringify(node.build_arguments, null, 2) + String.fromCharCode(10), { flag: 'wx' });
    const outputFile = join(artifactDirectory, node.product + '-' + resolvedIdentity + '.oci.tar');
    const layoutDirectory = join(artifactDirectory, node.product + '-' + resolvedIdentity + '.oci-layout');
    const invocation = await createBuildKitInvocation({
      plan, node, contextDirectory: snapshot.output_directory, outputFile,
      layoutDirectory, dependencyArtifacts, driver, builder: options['--builder'], builderEvidence,
    });
    process.stdout.write(JSON.stringify({
      status: 'prepared',
      build_identity: invocation.buildIdentity,
      planned_build_identity: node.build_identity,
      driver,
      command: invocation.command,
      args: invocation.args,
      context_directory: invocation.contextDirectory,
      output_file: invocation.outputFile,
      layout_directory: invocation.layoutDirectory,
      execute_hint: 'Add --execute to run this BuildKit invocation.',
    }, null, 2) + String.fromCharCode(10));
    return 0;
  }

  const storeDirectory = options['--job-store']
    ? resolve(options['--job-store'])
    : join(outputRoot, 'jobs');
  const execution = await executeBuildPlan({
    plan,
    catalogue,
    outputDirectory: outputRoot,
    storeDirectory,
    concurrency,
    driver,
    builder: options['--builder'] || null,
    builderEvidence,
  });
  process.stdout.write(JSON.stringify(execution, null, 2) + String.fromCharCode(10));
  return 0;
}
async function planCommand(argv) {
  const options = parseOptions(argv);
  const allowed = new Set(['--product', '--version', '--platform', '--cpu-profile', '--toolchain', '--compiler-version', '--compiler-report', '--include-optional']);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown plan option: ${key}`);
  for (const required of ['--product', '--platform', '--toolchain', '--compiler-version', '--compiler-report']) {
    if (!options[required]) throw new Error(`Missing required option: ${required}`);
  }
  const reportPath = resolve(options['--compiler-report']);
  const compilerReport = JSON.parse(await readFile(reportPath, 'utf8'));
  const catalogue = await loadProductCatalogue();
  const includeOptional = options['--include-optional'] === true;
  const graph = resolveDependencyGraph({ catalogue, product: options['--product'], version: options['--version'], includeOptional });
  const buildContextDigests = new Map();
  const productById = new Map(catalogue.products.map((item) => [item.id, item]));
  for (const node of graph.nodes) {
    const owner = productById.get(node.product);
    const recipe = owner.versions.find((item) => item.version === node.version)?.data;
    if (recipe?.build_context) {
      const evidence = await inspectBuildContext({
        productRoot: resolve(catalogue.root, owner.directory),
        recipe,
        productId: owner.id,
      });
      buildContextDigests.set(node.key, evidence);
    }
  }
  const plan = createBuildPlan({
    catalogue,
    product: options['--product'],
    version: options['--version'],
    platform: options['--platform'],
    cpuProfile: options['--cpu-profile'],
    toolchain: options['--toolchain'],
    compilerVersion: options['--compiler-version'],
    compilerReport,
    buildContextDigests,
    includeOptional,
  });
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  return plan.status === 'ready' ? 0 : 3;
}

export async function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V')) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === 'doctor') return doctor();
  if (argv[0] === 'catalogue') return catalogueCommand(argv.slice(1));
  if (argv[0] === 'cpu-probe') {
    try { return await cpuProbeCommand(argv.slice(1)); }
    catch (error) { process.stderr.write(`Forge cpu-probe error: ${error.message}` + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'cpu-check') {
    try { return await cpuCheckCommand(argv.slice(1)); }
    catch (error) { process.stderr.write(`Forge cpu-check error: ${error.message}` + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'profiles') return profilesCommand(argv.slice(1));
  if (argv[0] === 'serve') {
    try { return await serveCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge serve error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'jobs') {
    try { return await jobsCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge jobs error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'context') {
    try { return await contextCommand(argv.slice(1)); }
    catch (error) { process.stderr.write(`Forge context error: ${error.message}\n`); return 1; }
  }
  if (argv[0] === 'generate') {
    try { return await generateCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge generate error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'image') {
    try { return await imageCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge image error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'render') {
    try { return await renderCommand(argv.slice(1)); }
    catch (error) { process.stderr.write(`Forge render error: ${error.message}` + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'build') {
    try { return await buildCommand(argv.slice(1)); }
    catch (error) { process.stderr.write(`Forge build error: ${error.message}` + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'plan') {
    try { return await planCommand(argv.slice(1)); }
    catch (error) {
      process.stderr.write(`Forge plan error: ${error.message}\n`);
      return 1;
    }
  }
  process.stderr.write(`Unknown command or arguments: ${argv.join(' ')}\n\n`);
  process.stderr.write(HELP);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`Forge error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
