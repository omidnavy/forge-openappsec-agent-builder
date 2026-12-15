import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PRODUCTS_ROOT = process.env.FORGE_PRODUCTS_ROOT
  ? resolve(process.env.FORGE_PRODUCTS_ROOT)
  : resolve(APP_ROOT, '..', 'products');
const SCHEMA_ROOT = join(APP_ROOT, 'schemas');

const schemas = {
  product: JSON.parse(await readFile(join(SCHEMA_ROOT, 'product.schema.json'), 'utf8')),
  recipe: JSON.parse(await readFile(join(SCHEMA_ROOT, 'recipe.schema.json'), 'utf8')),
  cpuProfile: JSON.parse(await readFile(join(SCHEMA_ROOT, 'cpu-profile.schema.json'), 'utf8')),
};

function validateValue(value, schema, path, errors) {
  if (schema.const !== undefined && value !== schema.const) errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);

  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: must be an object`);
      return;
    }
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: is required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties || {}, key)) errors.push(`${path}.${key}: unknown property`);
      }
    }
    for (const [key, childSchema] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) validateValue(value[key], childSchema, `${path}.${key}`, errors);
    }
    return;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: must be an array`);
      return;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: must contain at least ${schema.minItems} item(s)`);
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) errors.push(`${path}: items must be unique`);
    value.forEach((item, index) => validateValue(item, schema.items || {}, `${path}[${index}]`, errors));
    return;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') { errors.push(`${path}: must be a string`); return; }
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: must not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: has an invalid format`);
    return;
  }
  if (schema.type === 'integer') {
    if (!Number.isInteger(value)) { errors.push(`${path}: must be an integer`); return; }
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be at least ${schema.minimum}`);
    return;
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') errors.push(`${path}: must be a boolean`);
}

export function validateManifest(value, kind) {
  const schema = schemas[kind];
  if (!schema) throw new Error('Unknown manifest kind: ' + kind);
  const errors = [];
  const rootPath = String.fromCharCode(36);
  validateValue(value, schema, rootPath, errors);
  return { valid: errors.length === 0, errors };
}

const cpuProfileCatalogue = JSON.parse(await readFile(join(APP_ROOT, 'data', 'cpu-profiles.json'), 'utf8'));
const cpuProfileValidation = validateManifest(cpuProfileCatalogue, 'cpuProfile');
if (!cpuProfileValidation.valid) throw new Error('Invalid CPU profile catalogue: ' + cpuProfileValidation.errors.join('; '));
const knownCpuProfiles = new Set(cpuProfileCatalogue.profiles.map((profile) => profile.id));

function safeSegment(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) && value !== '.' && value !== '..';
}

async function readJson(path, kind) {
  let parsed;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return { status: 'invalid', errors: ['Manifest must be a regular, non-symlink file'] };
  } catch (error) {
    return { status: 'invalid', errors: [error.code === 'ENOENT' ? 'Manifest file not found' : `Unable to inspect manifest: ${error.message}`] };
  }
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    return { status: 'invalid', errors: [error.code === 'ENOENT' ? 'Manifest file not found' : `JSON parse error: ${error.message}`] };
  }
  const validation = validateManifest(parsed, kind);
  return validation.valid
    ? { status: 'valid', data: parsed, errors: [] }
    : { status: 'invalid', data: parsed, errors: validation.errors };
}

export async function loadProductCatalogue(productsRoot = DEFAULT_PRODUCTS_ROOT) {
  const root = resolve(productsRoot);
  const entries = await readdir(root, { withFileTypes: true });
  const products = [];
  const ids = new Set();

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !safeSegment(entry.name)) continue;
    const productPath = resolve(root, entry.name);
    if (!productPath.startsWith(root + sep)) continue;
    let manifestExists = false;
    try {
      const children = await readdir(productPath, { withFileTypes: true });
      manifestExists = children.some((child) => child.name === 'product.json');
    } catch { continue; }

    if (!manifestExists) {
      products.push({ directory: entry.name, id: entry.name, status: 'legacy', versions: [] });
      continue;
    }

    const productResult = await readJson(join(productPath, 'product.json'), 'product');
    const product = { directory: entry.name, id: productResult.data?.id || entry.name, status: productResult.status, errors: productResult.errors, ...(productResult.data ? { manifest: productResult.data } : {}), versions: [] };
    if (productResult.status === 'valid') {
      const unknownCpuProfiles = (productResult.data.cpu_profiles || []).filter((profile) => !knownCpuProfiles.has(profile));
      if (unknownCpuProfiles.length) {
        product.status = 'invalid';
        product.errors.push('$.cpu_profiles: unknown CPU profile(s): ' + unknownCpuProfiles.join(', '));
      }
      if (productResult.data.id !== entry.name) {
        product.status = 'invalid';
        product.errors.push(`$.id: must match product directory "${entry.name}"`);
      }
      if (ids.has(productResult.data.id)) {
        product.status = 'invalid';
        product.errors.push(`Duplicate product id: ${productResult.data.id}`);
      }
      ids.add(productResult.data.id);
      const versionsRoot = join(productPath, 'versions');
      let versionEntries = [];
      try {
        const versionsInfo = await lstat(versionsRoot);
        if (versionsInfo.isDirectory() && !versionsInfo.isSymbolicLink()) {
          versionEntries = await readdir(versionsRoot, { withFileTypes: true });
        } else {
          product.status = 'invalid';
          product.errors.push('versions: must be a real directory, not a symlink');
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          product.status = 'invalid';
          product.errors.push(`versions: unable to inspect directory: ${error.message}`);
        }
      }
      for (const versionEntry of versionEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!versionEntry.isDirectory() || versionEntry.isSymbolicLink() || !safeSegment(versionEntry.name)) continue;
        const recipePath = resolve(versionsRoot, versionEntry.name, 'recipe.json');
        if (!recipePath.startsWith(versionsRoot + sep)) continue;
        try {
          const recipe = await readJson(recipePath, 'recipe');
          product.versions.push({
            version: versionEntry.name,
            status: recipe.status,
            errors: recipe.errors,
            ...(recipe.data ? { data: recipe.data } : {}),
          });
          if (recipe.status === 'valid' && recipe.data.upstream_version !== versionEntry.name) {
            product.versions.at(-1).status = 'invalid';
            product.versions.at(-1).errors.push(`$.upstream_version: must match version directory "${versionEntry.name}"`);
          }
          if (recipe.status === 'valid' && !productResult.data.artifact_kinds.includes(recipe.data.artifact.kind)) {
            product.versions.at(-1).status = 'invalid';
            product.versions.at(-1).errors.push('$.artifact.kind: ' + recipe.data.artifact.kind + ' is not declared by product.json');
          }
          if (recipe.status === 'valid' && recipe.data.artifact.platforms) {
            const unsupportedPlatforms = recipe.data.artifact.platforms.filter((platform) => !productResult.data.supported_platforms.includes(platform));
            if (unsupportedPlatforms.length) {
              product.versions.at(-1).status = 'invalid';
              product.versions.at(-1).errors.push(`$.artifact.platforms: unsupported by product.json: ${unsupportedPlatforms.join(', ')}`);
            }
          }
          if (recipe.status === 'valid' && recipe.data.cpu_profiles) {
            const supportedProfiles = productResult.data.cpu_profiles || [];
            const unsupportedProfiles = recipe.data.cpu_profiles.filter((profile) => !supportedProfiles.includes(profile));
            if (unsupportedProfiles.length) {
              product.versions.at(-1).status = 'invalid';
              product.versions.at(-1).errors.push(`$.cpu_profiles: unsupported by product.json: ${unsupportedProfiles.join(', ')}`);
            }
          }
        } catch (error) {
          if (error.code !== 'ENOENT') product.versions.push({ version: versionEntry.name, status: 'invalid', errors: [error.message] });
        }
      }
      const defaultRecipe = product.versions.find((version) => version.version === productResult.data.default_version);
      if (!defaultRecipe || defaultRecipe.status !== 'valid') {
        product.status = 'invalid';
        product.errors.push(`$.default_version: version "${productResult.data.default_version}" does not have a valid recipe`);
      }
    }
    products.push(product);
  }

  return {
    root,
    total: products.length,
    manifestCount: products.filter((product) => product.status !== 'legacy').length,
    legacyCount: products.filter((product) => product.status === 'legacy').length,
    invalidCount: products.filter((product) => product.status === 'invalid' || product.versions.some((version) => version.status === 'invalid')).length,
    products,
  };
}
