import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { getCpuProfile, getGoTargetEnvironment, resolveToolchainTarget } from './cpu-profiles.js';

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function targetSettings(profileId) {
  const profile = getCpuProfile(profileId);
  const gcc = resolveToolchainTarget(profile.id, 'gcc');
  const rust = resolveToolchainTarget(profile.id, 'rust');
  const go = getGoTargetEnvironment(profile.id);
  const march = gcc.args.find((arg) => arg.startsWith('-march='));
  const rustTarget = rust.args.find((arg) => arg.startsWith('target-cpu='));
  const goTarget = go.environment.GOAMD64;
  if (!march || !rustTarget || !/^v[1-4]$/.test(goTarget || '')) {
    throw new Error('CPU profile is missing a GCC, Rust, or Go target mapping: ' + profile.id);
  }
  const marchTarget = march.slice('-march='.length);
  const mtune = gcc.args.find((arg) => arg.startsWith('-mtune=')) || '-mtune=' + (profile.kind === 'microarchitecture' ? marchTarget : 'generic');
  return {
    profile: profile.id,
    march,
    mtune,
    rustTarget,
    goTarget,
    cgoFlags: [...gcc.args.filter((arg) => !arg.startsWith('-mtune=')), mtune].join(' '),
  };
}

function transformReferenceText(source, settings) {
  const changes = {
    march: 0,
    mtune: 0,
    rustTarget: 0,
    goTarget: 0,
    cpuTarget: 0,
    cpuTargetCase: 0,
    cpuCflagsDefault: 0,
    goTargetEnvironment: 0,
    cgoFlags: 0,
    haproxyFlags: 0,
    cflags: 0,
    cxxflags: 0,
  };
  let output = source;
  const replace = (pattern, replacement, key) => {
    output = output.replace(pattern, (...args) => {
      changes[key] += 1;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  };

  replace(/-march=[A-Za-z0-9._+-]+/g, settings.march, 'march');
  replace(/-mtune=[A-Za-z0-9._+-]+/g, settings.mtune, 'mtune');
  replace(/target-cpu=[A-Za-z0-9._+-]+/g, settings.rustTarget, 'rustTarget');
  replace(/\bGOAMD64=v[1-4]\b/g, 'GOAMD64=' + settings.goTarget, 'goTarget');

  replace(/CPU_TARGET=\$\{CPU_TARGET:-generic\}/g,
    () => 'CPU_TARGET=$' + '{CPU_TARGET:-' + settings.profile + '}', 'cpuTarget');
  replace(/\bCPU_TARGET=generic\b/g, 'CPU_TARGET=' + settings.profile, 'cpuTarget');
  replace(/(\$CPU_TARGET["']?\s*(?:==|=)\s*["']?)generic(["']?)/g,
    (_match, prefix, suffix) => prefix + settings.profile + suffix, 'cpuTarget');
  replace(/Only generic x86-64 is defined in this reference phase\./g,
    'Generated reference accepts CPU profile ' + settings.profile + '.', 'cpuTarget');

  output = output.replace(/(\bcase\b[^\r\n]*CPU_TARGET[^\r\n]*\bin[\s\S]*?)(?=\besac\b)/g, (block) => {
    if (!/\bgeneric\)/.test(block)) return block;
    changes.cpuTargetCase += 1;
    return block.replace(/\bgeneric\)/, settings.profile + ')');
  });

  replace(/^(\s*ARG\s+CPU_CFLAGS=)([^\r\n]*)$/gm, (_match, prefix, current) => {
    const value = current.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      const inner = value.slice(1, -1).trim();
      const combined = (inner ? inner + ' ' : '') + settings.cgoFlags;
      return prefix + '"' + combined + '"';
    }
    const combined = (value ? value + ' ' : '') + settings.cgoFlags;
    return prefix + '"' + combined + '"';
  }, 'cpuCflagsDefault');

  if (/\bGOARCH=amd64\b/.test(output)) {
    output = output.replace(/^(\s*ENV[^\r\n]*\bGOARCH=amd64[^\r\n]*)$/gm, (line) => {
      if (/\bGOAMD64=/.test(line)) {
        return line.replace(/\bGOAMD64=v[1-4]\b/g, 'GOAMD64=' + settings.goTarget);
      }
      changes.goTargetEnvironment += 1;
      return line + ' GOAMD64=' + settings.goTarget;
    });
  }

  if (/\bCGO_ENABLED=1\b/.test(output)) {
    output = output.replace(/^(\s*ENV[^\r\n]*\bCGO_ENABLED=1[^\r\n]*)$/gm, (line) => {
      if (!/\bCGO_CFLAGS=/.test(line)) {
        line += ' CGO_CFLAGS="' + settings.cgoFlags + '"';
        changes.cgoFlags += 1;
      }
      if (!/\bCGO_CXXFLAGS=/.test(line)) {
        line += ' CGO_CXXFLAGS="' + settings.cgoFlags + '"';
        changes.cgoFlags += 1;
      }
      return line;
    });
  }

  if (!/-march=/.test(source) && !/\bARG\s+CPU_CFLAGS=/.test(source)) {
    if (/\bCFLAGS="/.test(source)) {
      output = output.replace(/(\bCFLAGS=")([^"]*)(")/g, (_match, prefix, flags, suffix) => {
        changes.cflags += 1;
        return prefix + flags + ' ' + settings.cgoFlags + suffix;
      });
    }
    if (/\bCXXFLAGS="/.test(source)) {
      output = output.replace(/(\bCXXFLAGS=")([^"]*)(")/g, (_match, prefix, flags, suffix) => {
        changes.cxxflags += 1;
        return prefix + flags + ' ' + settings.cgoFlags + suffix;
      });
    }
  }

  if (!/-march=/.test(source) && /\bOPT_CFLAGS="/.test(source)) {
    output = output.replace(/(\bOPT_CFLAGS=")([^"]*)(")/g, (_match, prefix, flags, suffix) => {
      changes.haproxyFlags += 1;
      return prefix + flags + ' ' + settings.cgoFlags + suffix;
    });
  }

  return { text: output, changes };
}

async function resolveThroughExistingAncestors(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await resolveThroughExistingAncestors(parent), basename(path));
  }
}

async function copyProductTree(sourceDirectory, outputDirectory, relativePath, settings, changedFiles) {
  const entries = await readdir(sourceDirectory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const sourcePath = join(sourceDirectory, entry.name);
    const childRelative = relativePath ? relativePath + '/' + entry.name : entry.name;
    const destinationPath = join(outputDirectory, entry.name);
    const info = await lstat(sourcePath);

    if (info.isSymbolicLink()) {
      throw new Error('Reference build context contains a symlink: ' + childRelative);
    }
    if (info.isDirectory()) {
      await mkdir(destinationPath);
      await copyProductTree(sourcePath, destinationPath, childRelative, settings, changedFiles);
      await chmod(destinationPath, info.mode & 0o777);
      continue;
    }
    if (!info.isFile()) {
      throw new Error('Reference build context contains a non-regular file: ' + childRelative);
    }

    const original = await readFile(sourcePath);
    const isTransformable = childRelative === 'Containerfile' || childRelative === 'build.sh';
    let bytes = original;
    if (isTransformable && !original.includes(0)) {
      const rendered = transformReferenceText(original.toString('utf8'), settings);
      bytes = Buffer.from(rendered.text, 'utf8');
      if (!bytes.equals(original)) {
        changedFiles.push({
          path: childRelative,
          source_sha256: createHash('sha256').update(original).digest('hex'),
          generated_sha256: createHash('sha256').update(bytes).digest('hex'),
          changes: rendered.changes,
        });
      }
    }
    await writeFile(destinationPath, bytes, { flag: 'wx' });
    await chmod(destinationPath, info.mode & 0o777);
  }
}

/**
 * Copy a complete, existing product build context and alter only known CPU
 * tuning inputs in its Containerfile and shell build scripts.
 */
export async function generateReferenceBuildContext({ productRoot, productsRoot, productId, profileId = 'generic', outputDirectory }) {
  if (typeof productId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(productId)) {
    throw new Error('A valid reference product ID is required');
  }
  if (typeof outputDirectory !== 'string' || outputDirectory.trim() === '') {
    throw new Error('A generated build-context output directory is required');
  }

  const settings = targetSettings(profileId);
  const sourceRoot = resolve(productRoot);
  const sourceInfo = await lstat(sourceRoot);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error('Reference product root must be a real directory, not a symlink');
  }
  const realSourceRoot = await realpath(sourceRoot);

  const sourceContainerfile = join(realSourceRoot, 'Containerfile');
  const containerfileInfo = await lstat(sourceContainerfile);
  if (!containerfileInfo.isFile() || containerfileInfo.isSymbolicLink()) {
    throw new Error('Reference product is missing a regular Containerfile');
  }

  let outputRoot = await resolveThroughExistingAncestors(resolve(outputDirectory));
  const realProductsRoot = productsRoot ? await realpath(resolve(productsRoot)) : null;
  if (realProductsRoot && isWithin(realProductsRoot, outputRoot)) {
    throw new Error('Generated build context must be outside the reference products directory');
  }
  if (isWithin(realSourceRoot, outputRoot)) {
    throw new Error('Generated build context must be outside the reference product directory');
  }
  let metadataPath = outputRoot + '.forge-generation.json';
  if ((realProductsRoot && isWithin(realProductsRoot, metadataPath)) || isWithin(realSourceRoot, metadataPath)) {
    throw new Error('Generation metadata must be outside the reference product directory');
  }

  await mkdir(dirname(outputRoot), { recursive: true });
  const outputParent = await realpath(dirname(outputRoot));
  outputRoot = join(outputParent, basename(outputRoot));
  if ((realProductsRoot && isWithin(realProductsRoot, outputRoot)) || isWithin(realSourceRoot, outputRoot)) {
    throw new Error('Generated build context must be outside the reference products directory');
  }
  metadataPath = outputRoot + '.forge-generation.json';
  await mkdir(outputRoot);

  const changedFiles = [];
  let metadataAttempted = false;
  try {
    await copyProductTree(realSourceRoot, outputRoot, '', settings, changedFiles);
    const containerfilePath = join(outputRoot, 'Containerfile');
    const generatedContainerfile = await readFile(containerfilePath);
    const metadata = {
      schema_version: 1,
      product: productId,
      cpu_profile: settings.profile,
      compiler_targets: {
        gcc_clang: settings.cgoFlags.split(' '),
        rust: settings.rustTarget,
        go: 'GOAMD64=' + settings.goTarget,
      },
      reference_containerfile_sha256: createHash('sha256').update(await readFile(sourceContainerfile)).digest('hex'),
      generated_containerfile_sha256: createHash('sha256').update(generatedContainerfile).digest('hex'),
      changed_files: changedFiles,
    };
    metadataAttempted = true;
    await writeFile(metadataPath, JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx' });
    return { ...metadata, output_directory: outputRoot, containerfile: containerfilePath, metadata_file: metadataPath };
  } catch (error) {
    await rm(outputRoot, { recursive: true, force: true });
    if (metadataAttempted && error.code !== 'EEXIST') await rm(outputRoot + '.forge-generation.json', { force: true });
    throw error;
  }
}

export { transformReferenceText };
