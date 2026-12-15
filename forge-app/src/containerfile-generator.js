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
  if (files.some((file) => file.path === 'forge-build-context.json')) {
    throw new Error('forge-build-context.json is reserved for generated metadata');
  }
  const contextManifest = files.map(({ path, size, mode, sha256 }) => ({ path, size, mode, sha256 }));
  const contextDigest = createHash('sha256').update(JSON.stringify(contextManifest)).digest('hex');
  const containerfile = files.find((file) => file.path === containerfileRelative);
  return {
    schema_version: 1,
    product: productId || null,
    upstream_version: recipe.upstream_version,
    recipe_revision: recipe.recipe_revision,
    containerfile: containerfileRelative,
    containerfile_sha256: containerfile.sha256,
    context_digest: contextDigest,
    files: contextManifest,
  };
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
  const metadata = {
    schema_version: 1,
    product: productId || null,
    upstream_version: recipe.upstream_version,
    recipe_revision: recipe.recipe_revision,
    containerfile: containerfileRelative,
    containerfile_sha256: containerfile.sha256,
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
