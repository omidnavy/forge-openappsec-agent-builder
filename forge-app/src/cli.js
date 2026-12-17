#!/usr/bin/env node

import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';
import { loadProductCatalogue } from './catalogue.js';
import { cpuProfileArchitecture, getCpuProfile, listCpuProfiles } from './cpu-profiles.js';
import { startForgeApiServer } from './api-server.js';
import { generateReferenceBuildContext } from './reference-containerfile.js';
import { buildReferenceImage } from './reference-image-builder.js';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY_ROOT = resolve(APP_ROOT, '..');
const VERSION = '0.1.0';
const MINIMUM_NODE_VERSION = [26, 15, 0];

const HELP = `Forge — System Atlas Factory Forge

Usage:
  forge [--help] [--version]
  forge doctor
  forge catalogue [--json]
  forge profiles [--json]
  forge generate [--product ID] [--cpu-profile PROFILE] --output DIRECTORY
  forge image --context DIRECTORY --tag IMAGE[:TAG] [--engine podman|buildx] [--platform linux/amd64] [--build-contexts FILE] [--build-arg NAME=VALUE ...] [--target STAGE] [--push | --oci-archive FILE]
  forge serve [--workspace DIRECTORY] [--port PORT]

Commands:
  doctor      Check Node.js, the reference corpus and available image engines
  catalogue   List reference products and manifest validation status
  profiles    List supported x86-64 CPU optimization profiles
  generate    Create CPU-profiled copies of all references or one product
  image       Build, load, push or export a generated reference image (Podman default; --engine buildx selects Docker Buildx)
  serve       Run the authenticated, loopback-only image API

The normal workflow is generate -> image. Product references remain the source of truth.
`;

function commandVersion(command) {
  const result = spawnSync(command[0], command.slice(1), {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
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
  const nodeVersion = process.versions.node.split('.').map(Number);
  const nodeSupported = compareVersions(nodeVersion, MINIMUM_NODE_VERSION) >= 0;
  let catalogueAvailable = false;
  try {
    await access(resolve(REPOSITORY_ROOT, 'products', 'README.md'), constants.R_OK);
    catalogueAvailable = true;
  } catch {}

  const podman = commandVersion(['podman', '--version']);
  const buildx = commandVersion(['docker', 'buildx', 'version']);
  const checks = [
    { name: 'Node.js >= 26.15.0', ok: nodeSupported, detail: process.version },
    { name: 'Forge reference corpus', ok: catalogueAvailable, detail: catalogueAvailable ? 'products/ found' : 'Run Forge from its source checkout' },
    { name: 'Podman (default image engine)', ok: Boolean(podman), detail: podman || 'not found' },
    { name: 'Docker Buildx (optional)', ok: Boolean(buildx), detail: buildx || 'not found' },
  ];

  for (const check of checks) {
    const required = check.name !== 'Docker Buildx (optional)';
    const marker = check.ok ? 'PASS' : required && check.name === 'Podman (default image engine)' && buildx ? 'INFO' : required ? 'FAIL' : 'INFO';
    process.stdout.write(`${marker.padEnd(5)} ${check.name}: ${check.detail}\n`);
  }
  const engineAvailable = Boolean(podman || buildx);
  process.stdout.write('\n');
  return nodeSupported && catalogueAvailable && engineAvailable ? 0 : 1;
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
  process.stdout.write('No native-host target is permitted; generic remains the portable default.\n');
  return 0;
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
  const flags = new Set(['--json', '--push']);
  const repeatedValueOptions = new Set(['--build-arg']);
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (flags.has(key)) {
      if (Object.hasOwn(options, key)) throw new Error(`Duplicate option: ${key}`);
      options[key] = true;
      continue;
    }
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
  const allowed = new Set(['--workspace', '--port']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new Error('Unknown serve option: ' + key);
  }
  const token = process.env.FORGE_API_TOKEN;
  if (!token) throw new Error('FORGE_API_TOKEN must contain a random URL-safe token of at least 32 characters');
  const portText = options['--port'] === undefined ? '8765' : options['--port'];
  if (!/^(0|[1-9][0-9]*)$/.test(portText) || Number(portText) > 65535) {
    throw new Error('--port must be an integer from 0 to 65535');
  }
  const workspace = resolve(options['--workspace'] || './forge-output/generated');
  const server = await startForgeApiServer({
    workspaceDirectory: workspace,
    token,
    port: Number(portText),
  });
  const address = server.address();
  process.stdout.write(`Forge authenticated image API listening at http://127.0.0.1:${address.port}\n`);
  process.stdout.write('Route: POST /v1/images\n');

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
      server.closeAllConnections();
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
      productsRoot: catalogue.root,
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
      productsRoot: catalogue.root,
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
  if (argv[0] === 'profiles') return profilesCommand(argv.slice(1));
  if (argv[0] === 'serve') {
    try { return await serveCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge serve error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'generate') {
    try { return await generateCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge generate error: ' + error.message + String.fromCharCode(10)); return 1; }
  }
  if (argv[0] === 'image') {
    try { return await imageCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('Forge image error: ' + error.message + String.fromCharCode(10)); return 1; }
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
