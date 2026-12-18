import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { startForgeApiServer } from '../src/api-server.js';

const TOKEN = 'forge-test-token-' + 'a'.repeat(32);

async function withApi(callback, serverOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'forge-api-test-'));
  const workspaceDirectory = join(root, 'generated');
  const server = await startForgeApiServer({
    workspaceDirectory,
    token: TOKEN,
    port: 0,
    ...serverOptions,
  });
  const address = server.address();
  try {
    assert.equal(address.address, '127.0.0.1');
    await callback('http://127.0.0.1:' + address.port, workspaceDirectory);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(root, { recursive: true, force: true });
  }
}

function auth(token = TOKEN) {
  return { Authorization: 'Bearer ' + token };
}

function imageRequest(overrides = {}) {
  return {
    product: 'openappsec-agent',
    cpu_profile: 'generic',
    tag: 'local/forge/openappsec-agent:generic',
    ...overrides,
  };
}

test('API refuses missing, short and non-URL-safe tokens', async () => {
  await assert.rejects(startForgeApiServer({ token: '', port: 0 }), /32 to 512 URL-safe/);
  await assert.rejects(startForgeApiServer({ token: 'short', port: 0 }), /32 to 512 URL-safe/);
  await assert.rejects(startForgeApiServer({ token: 'x'.repeat(32) + ' ', port: 0 }), /32 to 512 URL-safe/);
});

test('API requires bearer authentication and exposes only the image route', async () => {
  await withApi(async (base) => {
    const unauthenticated = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest()),
    });
    assert.equal(unauthenticated.status, 401);

    const wrongToken = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth('z'.repeat(40)), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest()),
    });
    assert.equal(wrongToken.status, 401);

    const removedRoute = await fetch(base + '/v1/jobs', { method: 'POST', headers: auth() });
    assert.equal(removedRoute.status, 404);

    const getImage = await fetch(base + '/v1/images', { headers: auth() });
    assert.equal(getImage.status, 405);
    assert.equal(getImage.headers.get('allow'), 'POST');

    const unknown = await fetch(base + '/v1/not-a-route', { method: 'POST', headers: auth() });
    assert.equal(unknown.status, 404);
  });
});

test('API generates a profile-specific reference and builds it through the configured workspace', async () => {
  let received;
  await withApi(async (base, workspaceDirectory) => {
    const response = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest({
        cpu_profile: 'haswell',
        tag: 'local/forge/openappsec-agent:haswell',
        oci_archive: true,
      })),
    });
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload));
    assert.equal(payload.generation.product, 'openappsec-agent');
    assert.equal(payload.generation.cpu_profile, 'haswell');
    assert.ok(payload.generation.output_directory.startsWith(workspaceDirectory));
    assert.equal(payload.image.status, 'built');
    assert.equal(received.options.tag, 'local/forge/openappsec-agent:haswell');
    assert.equal(received.options.engine, 'podman');
    assert.equal(received.options.platform, 'linux/amd64');
    assert.equal(received.options.push, false);
    assert.ok(received.options.ociArchive.startsWith(workspaceDirectory));
    assert.ok(received.options.ociArchive.endsWith('.oci.tar.gz'));
    assert.equal(received.execution.stdio, 'ignore');
    const containerfile = await readFile(payload.generation.containerfile, 'utf8');
    const buildScript = await readFile(join(payload.generation.output_directory, 'build.sh'), 'utf8');
    assert.match(containerfile, /ARG CPU_TARGET=haswell/);
    assert.match(buildScript, /haswell\) cpu_flags="-march=haswell -mtune=haswell"/);
    const metadata = JSON.parse(await readFile(payload.generation.metadata_file, 'utf8'));
    assert.equal(metadata.cpu_profile, 'haswell');
  }, {
    imageBuilderImpl: async (options, execution) => {
      received = { options, execution };
      return { status: 'built', tag: options.tag, platform: options.platform, output_mode: 'load' };
    },
  });
});

test('API validates image requests and never accepts caller-selected filesystem output paths', async () => {
  await withApi(async (base) => {
    const invalidRequests = [
      imageRequest({ build_contexts: { runtime: '/tmp/provider' } }),
      imageRequest({ output_directory: '/tmp/forge-owned' }),
      imageRequest({ push: true, oci_archive: true }),
      imageRequest({ engine: 'buildah' }),
      imageRequest({ platform: 'linux/arm64' }),
      imageRequest({ cpu_profile: 'unknown-profile' }),
      imageRequest({ target: '../unsafe' }),
      imageRequest({ build_contexts: { Runtime: 'docker-image://example/runtime:1' } }),
    ];
    for (const body of invalidRequests) {
      const response = await fetch(base + '/v1/images', {
        method: 'POST',
        headers: { ...auth(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).error.code, 'BAD_REQUEST');
    }
  });
});

test('API enforces JSON content type, request shape and a 64 KiB body limit', async () => {
  await withApi(async (base) => {
    const wrongType = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(wrongType.status, 415);

    const malformed = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(malformed.status, 400);

    const array = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: '[]',
    });
    assert.equal(array.status, 400);

    const query = await fetch(base + '/v1/images?push=true', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest()),
    });
    assert.equal(query.status, 400);

    const large = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: ' '.repeat(64 * 1024 + 1),
    });
    assert.equal(large.status, 413);
  });
});

test('API forwards named image contexts, targets and selected engine to the image builder', async () => {
  let received;
  await withApi(async (base) => {
    const response = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest({
        engine: 'buildx',
        target: 'runtime',
        build_contexts: { runtime: 'docker-image://localhost/forge/runtime:generic' },
        push: true,
      })),
    });
    assert.equal(response.status, 201);
    assert.equal(received.options.engine, 'buildx');
    assert.equal(received.options.target, 'runtime');
    assert.deepEqual(received.options.buildContexts, { runtime: 'docker-image://localhost/forge/runtime:generic' });
    assert.equal(received.options.push, true);
    assert.equal(received.options.ociArchive, undefined);
  }, {
    imageBuilderImpl: async (options) => {
      received = { options };
      return { status: 'built', engine: options.engine };
    },
  });
});

test('API returns the generated reference location when the requested image build fails', async () => {
  await withApi(async (base, workspaceDirectory) => {
    const response = await fetch(base + '/v1/images', {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageRequest()),
    });
    const payload = await response.json();
    assert.equal(response.status, 422);
    assert.equal(payload.error.code, 'IMAGE_BUILD_FAILED');
    assert.ok(payload.generation.output_directory.startsWith(workspaceDirectory));
    const generated = await readFile(payload.generation.containerfile, 'utf8');
    assert.match(generated, /ARG CPU_TARGET=generic/);
  }, {
    imageBuilderImpl: async () => { throw new Error('Podman image build failed (exit code 1)'); },
  });
});

test('API refuses a workspace inside the source products directory before creating it', async () => {
  const testDirectory = dirname(fileURLToPath(import.meta.url));
  const workspace = join(resolve(testDirectory, '../../products'), '.forge-api-unsafe-workspace');
  await assert.rejects(
    startForgeApiServer({ workspaceDirectory: workspace, token: TOKEN, port: 0 }),
    /outside the source products directory/
  );
  await assert.rejects(access(workspace), { code: 'ENOENT' });
});

test('API refuses nested workspaces through source-tree symlinks before creating directories', async () => {
  const testDirectory = dirname(fileURLToPath(import.meta.url));
  const productsRoot = resolve(testDirectory, '../../products');
  const root = await mkdtemp(join(tmpdir(), 'forge-api-products-symlink-'));
  const linkedProducts = join(root, 'linked-products');
  const workspace = join(linkedProducts, 'nested', 'workspace');
  try {
    await symlink(productsRoot, linkedProducts);
    await assert.rejects(
      startForgeApiServer({ workspaceDirectory: workspace, token: TOKEN, port: 0 }),
      /outside the source products directory/
    );
    await assert.rejects(access(join(productsRoot, 'nested')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('API refuses a symlink as the configured workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-api-symlink-'));
  const realWorkspace = join(root, 'real-workspace');
  const linkedWorkspace = join(root, 'linked-workspace');
  try {
    await mkdir(realWorkspace);
    await symlink(realWorkspace, linkedWorkspace);
    await assert.rejects(
      startForgeApiServer({ workspaceDirectory: linkedWorkspace, token: TOKEN, port: 0 }),
      /real directory, not a symlink/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
