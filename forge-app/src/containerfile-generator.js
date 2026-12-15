import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function assertRelativePath(value, label, { allowDot = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || isAbsolute(value)) {
    throw new Error(`${label} must be a non-empty relative POSIX path`);
  }
  if (allowDot && value === '.') return value;
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} contains an unsafe path segment: ${value}`);
  }
  return value;
}

function declaredBuildArguments(bytes) {
  const source = bytes.toString('utf8');
  if (source.includes(String.fromCharCode(0))) throw new Error('Containerfile contains a NUL byte');
  const names = new Set();
  const pattern = /^[ \t]*ARG[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*=.*)?[ \t]*$/gm;
  for (const match of source.matchAll(pattern)) names.add(match[1]);
  return [...names].sort();
}

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

async function resolveWithoutSymlinks(root, relativePath, label) {
  let current = root;
  for (const segment of relativePath === '.' ? [] : relativePath.split('/')) {
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`${label} must not traverse symlinks: ${relativePath}`);
  }
  return current;
}

async function collectFiles(contextRoot, includePaths) {
  const files = new Map();

  async function visit(absolutePath, relativePath) {
    const info = await lstat(absolutePath);
    if (info.isSymbolicLink()) throw new Error(`Build context contains a symlink: ${relativePath}`);
    if (info.isFile()) {
      const bytes = await readFile(absolutePath);
      const mode = (info.mode & 0o777).toString(8).padStart(3, '0');
      files.set(relativePath, {
        path: relativePath,
        bytes,
        size: bytes.length,
        mode,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      return;
    }
    if (!info.isDirectory()) throw new Error(`Build context contains a non-regular file: ${relativePath}`);
    const entries = await readdir(absolutePath, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const childRelative = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      await visit(join(absolutePath, entry.name), childRelative);
    }
  }

  for (const includePath of includePaths) {
    const safePath = assertRelativePath(includePath, 'build_context.include[]');
    const absolutePath = await resolveWithoutSymlinks(contextRoot, safePath, 'Build context');
    await visit(absolutePath, safePath);
  }

  return [...files.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/**
 * Create a byte-preserving, deterministic snapshot of a recipe's declared build
 * context. This deliberately does not rewrite Containerfile instructions or
 * inject CPU flags; profile-specific argument mappings are a separate contract.
 */
export async function inspectBuildContext({ productRoot, recipe, productId }) {
  if (!recipe || typeof recipe !== 'object' || !recipe.build_context) {
    throw new Error('Recipe does not declare build_context metadata');
  }
  const declaration = recipe.build_context;
  if (!Array.isArray(declaration.include) || declaration.include.length === 0) {
    throw new Error('build_context.include must contain at least one path');
  }
  const productRootPath = resolve(productRoot);
  const productInfo = await lstat(productRootPath);
  if (!productInfo.isDirectory() || productInfo.isSymbolicLink()) {
    throw new Error('Product root must be a real directory, not a symlink');
  }
  const contextRelative = assertRelativePath(declaration.context, 'build_context.context', { allowDot: true });
  const containerfileRelative = assertRelativePath(declaration.containerfile, 'build_context.containerfile');
  const contextRoot = await resolveWithoutSymlinks(productRootPath, contextRelative, 'Build context root');
  const contextInfo = await lstat(contextRoot);
  if (!contextInfo.isDirectory()) throw new Error('build_context.context must resolve to a directory');
  const files = await collectFiles(contextRoot, declaration.include);
  if (!files.some((file) => file.path === containerfileRelative)) {
    throw new Error('build_context.include must include the declared Containerfile');
  }
  if (files.some((file) => ['forge-build-context.json', 'forge-build-args.json'].includes(file.path))) {
    throw new Error('forge-build-context.json is reserved for generated metadata');
  }
  const contextManifest = files.map(({ path, size, mode, sha256 }) => ({ path, size, mode, sha256 }));
  const contextDigest = createHash('sha256').update(JSON.stringify(contextManifest)).digest('hex');
  const containerfile = files.find((file) => file.path === containerfileRelative);
  const declaredBuildArgs = declaredBuildArguments(containerfile.bytes);
  return {
    schema_version: 1,
    product: productId || null,
    upstream_version: recipe.upstream_version,
    recipe_revision: recipe.recipe_revision,
    containerfile: containerfileRelative,
    containerfile_sha256: containerfile.sha256,
    declared_build_args: declaredBuildArgs,
    context_digest: contextDigest,
    files: contextManifest,
  };
}
/** Render only recipe-mapped Containerfile ARG values; never rewrite source instructions. */
export function renderBuildArguments({ recipe, profileId, toolchain, compilerArgs, compilerTarget, contextEvidence }) {
  const mapping = recipe?.build_context?.build_arguments;
  if (!mapping) throw new Error('Recipe does not declare build_context.build_arguments');
  if (!Array.isArray(mapping.toolchains) || !mapping.toolchains.includes(toolchain)) throw new Error(`Recipe build context does not support toolchain: ${toolchain}`);
  if (typeof profileId !== 'string' || !profileId) throw new Error('A resolved CPU profile is required');
  if (!contextEvidence || !Array.isArray(contextEvidence.declared_build_args)) throw new Error('Inspected Containerfile ARG declarations are required');
  if (!/^[a-f0-9]{64}$/.test(contextEvidence.context_digest || '') || !/^[a-f0-9]{64}$/.test(contextEvidence.containerfile_sha256 || '')) throw new Error('Invalid inspected build-context digest evidence');
  if (!Array.isArray(compilerArgs) || compilerArgs.some((arg) => typeof arg !== 'string' || arg.includes(String.fromCharCode(10)) || arg.includes(String.fromCharCode(13)) || arg.includes(String.fromCharCode(0)))) throw new Error('Compiler target arguments must be a safe string array');
  const declared = new Set(contextEvidence.declared_build_args);
  const buildArgs = {};
  const profileArg = mapping.cpu_profile;
  if (typeof profileArg !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(profileArg)) throw new Error('Invalid CPU profile ARG mapping');
  if (!declared.has(profileArg)) throw new Error(`Mapped CPU profile ARG is not declared by the Containerfile: ${profileArg}`);
  buildArgs[profileArg] = profileId;
  const compilerArg = mapping.compiler_flags?.[toolchain];
  if (compilerArg !== undefined) {
    if (compilerArg === profileArg) throw new Error('CPU profile and compiler flags must map to distinct Containerfile ARGs');
    if (typeof compilerArg !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(compilerArg)) throw new Error(`Invalid compiler flags ARG mapping for ${toolchain}`);
    if (!declared.has(compilerArg)) throw new Error(`Mapped compiler flags ARG is not declared by the Containerfile: ${compilerArg}`);
  if (!Array.isArray(compilerArgs) || compilerArgs.some((arg) => typeof arg !== 'string' || arg.includes(String.fromCharCode(10)) || arg.includes(String.fromCharCode(13)) || arg.includes(String.fromCharCode(0)))) throw new Error('Compiler target arguments must be a safe string array');
    buildArgs[compilerArg] = compilerArgs.join(' ');
  } else if (profileId !== 'generic') throw new Error(`Recipe has no ${toolchain} compiler flags ARG mapping for optimized profile ${profileId}`);
  return { schema_version: 1, product: contextEvidence.product, upstream_version: recipe.upstream_version, recipe_revision: recipe.recipe_revision, cpu_profile: profileId, toolchain, compiler_target: compilerTarget || null, compiler_args: [...(compilerArgs || [])], build_args: buildArgs, containerfile: contextEvidence.containerfile, containerfile_sha256: contextEvidence.containerfile_sha256, context_digest: contextEvidence.context_digest };
}
export async function createBuildContextSnapshot({ productRoot, recipe, productId, outputDirectory }) {
  if (!recipe || typeof recipe !== 'object' || !recipe.build_context) {
    throw new Error('Recipe does not declare build_context metadata');
  }
  const declaration = recipe.build_context;
  if (!Array.isArray(declaration.include) || declaration.include.length === 0) {
    throw new Error('build_context.include must contain at least one path');
  }

  const productRootPath = resolve(productRoot);
  const productInfo = await lstat(productRootPath);
  if (!productInfo.isDirectory() || productInfo.isSymbolicLink()) {
    throw new Error('Product root must be a real directory, not a symlink');
  }

  const contextRelative = assertRelativePath(declaration.context, 'build_context.context', { allowDot: true });
  const containerfileRelative = assertRelativePath(declaration.containerfile, 'build_context.containerfile');
  const contextRoot = await resolveWithoutSymlinks(productRootPath, contextRelative, 'Build context root');
  const contextInfo = await lstat(contextRoot);
  if (!contextInfo.isDirectory()) throw new Error('build_context.context must resolve to a directory');

  const files = await collectFiles(contextRoot, declaration.include);
  if (!files.some((file) => file.path === containerfileRelative)) {
    throw new Error('build_context.include must include the declared Containerfile');
  }
  if (files.some((file) => file.path === 'forge-build-context.json')) {
    throw new Error('forge-build-context.json is reserved for generated metadata');
  }

  const contextManifest = files.map(({ path, size, mode, sha256 }) => ({ path, size, mode, sha256 }));
  const contextDigest = createHash('sha256').update(JSON.stringify(contextManifest)).digest('hex');
  const containerfile = files.find((file) => file.path === containerfileRelative);
  const declaredBuildArgs = declaredBuildArguments(containerfile.bytes);
  const metadata = {
    schema_version: 1,
    product: productId || null,
    upstream_version: recipe.upstream_version,
    recipe_revision: recipe.recipe_revision,
    containerfile: containerfileRelative,
    containerfile_sha256: containerfile.sha256,
    declared_build_args: declaredBuildArgs,
    context_digest: contextDigest,
    files: contextManifest,
  };

  const outputPath = resolve(outputDirectory);
  if (isWithin(productRootPath, outputPath)) {
    throw new Error('Output directory must be outside the source product directory');
  }
  await mkdir(dirname(outputPath), { recursive: true });
  await mkdir(outputPath);
  try {
    for (const file of files) {
      const destination = join(outputPath, ...file.path.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, file.bytes, { flag: 'wx' });
      await chmod(destination, Number.parseInt(file.mode, 8));
    }
    await writeFile(join(outputPath, 'forge-build-context.json'), `${JSON.stringify(metadata, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    await rm(outputPath, { recursive: true, force: true });
    throw error;
  }

  return { ...metadata, output_directory: outputPath };
}
