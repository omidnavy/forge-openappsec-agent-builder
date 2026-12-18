import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  compressOciArchiveFile,
  executeReferenceImageBuild,
  findRequiredNamedBuildContexts,
  prepareReferenceImageBuild,
} from '../src/reference-image-builder.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-image-builder-'));
  const context = join(root, 'generated');
  const runtime = join(root, 'runtime');
  await mkdir(context);
  await mkdir(runtime);
  const containerfile = [
    'FROM debian:trixie-slim AS builder',
    'COPY --from=runtime /usr/local/lib/ /usr/local/lib/',
    'COPY --from=builder /tmp/build /tmp/build',
    'RUN --mount=type=bind,from=runtime-dev,target=/deps --mount=type=bind,from=spoa,target=/spoa true',
    'FROM scratch AS artifact',
    'COPY --from=builder /opt/forge/artifacts/ /opt/forge/artifacts/',
    '',
  ].join('\n');
  await writeFile(join(context, 'Containerfile'), containerfile);
  return { root, context, runtime, containerfile };
}

function tarArchive(entries) {
  const chunks = [];
  for (const [name, data] of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    chunks.push(header, data);
    const padding = (512 - data.length % 512) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function tinyOciArchive() {
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const descriptor = (bytes, mediaType) => ({
    mediaType,
    digest: 'sha256:' + digest(bytes),
    size: bytes.length,
  });
  const layer = tarArchive([['hello.txt', Buffer.from('forge archive test')]]);
  const config = Buffer.from(JSON.stringify({
    architecture: 'amd64',
    os: 'linux',
    rootfs: { type: 'layers', diff_ids: ['sha256:' + digest(layer)] },
    config: {},
  }));
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: descriptor(config, 'application/vnd.oci.image.config.v1+json'),
    layers: [descriptor(layer, 'application/vnd.oci.image.layer.v1.tar')],
  }));
  const index = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    manifests: [{
      ...descriptor(manifest, 'application/vnd.oci.image.manifest.v1+json'),
      platform: { os: 'linux', architecture: 'amd64' },
    }],
  }));
  return tarArchive([
    ['oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}')],
    ['index.json', index],
    ['blobs/sha256/' + digest(manifest), manifest],
    ['blobs/sha256/' + digest(config), config],
    ['blobs/sha256/' + digest(layer), layer],
  ]);
}

test('detects external named contexts but ignores internal Dockerfile stages', () => {
  const source = [
    'FROM debian:trixie-slim AS builder',
    'COPY --from=runtime /usr/lib/ /usr/lib/',
    'COPY --from=builder /tmp/out /tmp/out',
    'FROM scratch AS artifact',
    'COPY --from=artifact /artifacts/ /artifacts/',
    'RUN --mount=type=bind,from=runtime-dev,target=/deps --mount=type=bind,from=spoa,target=/spoa true',
  ].join('\n');
  assert.deepEqual(findRequiredNamedBuildContexts(source), ['runtime', 'runtime-dev', 'spoa']);
});

test('detects named contexts in Dockerfile instructions continued across lines', () => {
  const source = [
    'FROM debian:trixie-slim AS builder',
    'COPY \\',
    '  --from=runtime \\',
    '  /usr/lib/ /usr/lib/',
    'RUN \\',
    '  --mount=type=bind,from=runtime-dev,target=/deps \\',
    '  --mount=type=bind,from=builder,target=/build \\',
    '  true',
    'FROM scratch',
    'COPY \\',
    '  --from=builder \\',
    '  /out /out',
  ].join('\n');
  assert.deepEqual(findRequiredNamedBuildContexts(source), ['runtime', 'runtime-dev']);
});

test('prepares named OCI contexts referenced by ARG-expanded FROM instructions', async () => {
  const data = await fixture();
  try {
    await writeFile(join(data.context, 'Containerfile'), [
      'ARG PCRE2_PROVIDER_IMAGE=localhost/forge/pcre2:default',
      'ARG ZLIB_PROVIDER_IMAGE=localhost/forge/zlib:default',
      'FROM ${PCRE2_PROVIDER_IMAGE} AS pcre2',
      'FROM $ZLIB_PROVIDER_IMAGE AS zlib',
      'FROM debian:trixie-slim AS builder',
      'COPY --from=pcre2 /provider/ /provider/',
      'COPY --from=zlib /provider/ /provider/',
    ].join('\n'));

    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'local/forge/suricata:generic',
      platform: 'linux/amd64',
      buildArgs: [
        'PCRE2_PROVIDER_IMAGE=pcre2',
        'ZLIB_PROVIDER_IMAGE=zlib',
      ],
      buildContexts: {
        pcre2: 'oci-layout:///tmp/forge-pcre2.oci-layout',
        zlib: 'oci-layout:///tmp/forge-zlib.oci-layout',
      },
      cwd: data.root,
    });

    assert.deepEqual(invocation.required_build_contexts, ['pcre2', 'zlib']);
    assert.ok(invocation.args.includes('--build-arg'));
    assert.ok(invocation.args.includes('PCRE2_PROVIDER_IMAGE=pcre2'));
    assert.ok(invocation.args.includes('ZLIB_PROVIDER_IMAGE=zlib'));
    assert.ok(invocation.args.includes('pcre2=oci-layout:///tmp/forge-pcre2.oci-layout'));
    assert.ok(invocation.args.includes('zlib=oci-layout:///tmp/forge-zlib.oci-layout'));
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('prepares a Buildx image invocation with all required named contexts', async () => {
  const data = await fixture();
  try {
    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'local/forge/demo:haswell',
      platform: 'linux/amd64',
      buildContexts: {
        runtime: 'docker-image://localhost/forge/runtime:1.0-generic',
        'runtime-dev': 'oci-layout:///tmp/forge-runtime-dev.oci-layout@sha256:' + 'a'.repeat(64),
        spoa: data.runtime,
      },
      cwd: data.root,
    });
    assert.equal(invocation.command, 'docker');
    assert.equal(invocation.output_mode, 'load');
    assert.deepEqual(invocation.required_build_contexts, ['runtime', 'runtime-dev', 'spoa']);
    assert.ok(invocation.args.includes('--load'));
    assert.ok(invocation.args.includes('--build-context'));
    assert.ok(invocation.args.includes('runtime=docker-image://localhost/forge/runtime:1.0-generic'));
    assert.ok(invocation.args.includes('runtime-dev=oci-layout:///tmp/forge-runtime-dev.oci-layout@sha256:' + 'a'.repeat(64)));
    assert.equal(invocation.args.at(-1), resolve(data.context));
    assert.equal(invocation.args[0], 'buildx');
    assert.equal(invocation.args[1], 'build');
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('passes repeated validated build arguments to Buildx as separate argv values', async () => {
  const data = await fixture();
  try {
    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'local/forge/demo:generic',
      buildArgs: ['BUILD_JOBS=4', 'DEBIAN_SNAPSHOT=20261209T000000Z', 'RUN_REGTESTS=1'],
      buildContexts: {
        runtime: 'docker-image://localhost/forge/runtime:tag',
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
    });
    assert.deepEqual(invocation.build_args, [
      'BUILD_JOBS=4',
      'DEBIAN_SNAPSHOT=20261209T000000Z',
      'RUN_REGTESTS=1',
    ]);
    assert.deepEqual(invocation.args.filter((value, index, values) => value === '--build-arg'), [
      '--build-arg', '--build-arg', '--build-arg',
    ]);
    assert.ok(invocation.args.includes('BUILD_JOBS=4'));
    assert.ok(invocation.args.includes('DEBIAN_SNAPSHOT=20261209T000000Z'));
    assert.ok(invocation.args.includes('RUN_REGTESTS=1'));
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('rejects malformed or duplicate image build arguments', async () => {
  const data = await fixture();
  const base = {
    contextDirectory: data.context,
    tag: 'local/forge/demo:generic',
    buildContexts: {
      runtime: 'docker-image://localhost/forge/runtime:tag',
      'runtime-dev': data.runtime,
      spoa: data.runtime,
    },
  };
  try {
    await assert.rejects(
      prepareReferenceImageBuild({ ...base, buildArgs: ['BUILD_JOBS'] }),
      /NAME=VALUE syntax/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({ ...base, buildArgs: ['BUILD-JOBS=4'] }),
      /NAME=VALUE syntax/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({ ...base, buildArgs: ['BUILD_JOBS=4', 'BUILD_JOBS=8'] }),
      /Duplicate build argument: BUILD_JOBS/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({ ...base, buildArgs: 'BUILD_JOBS=4' }),
      /must be an array/,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('accepts a selected Dockerfile target and push output mode', async () => {
  const data = await fixture();
  try {
    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'registry.example.test/forge/demo:haswell',
      target: 'artifact',
      push: true,
      buildContexts: {
        runtime: 'docker-image://localhost/forge/runtime:1.0-generic',
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
    });
    assert.equal(invocation.target, 'artifact');
    assert.equal(invocation.output_mode, 'push');
    assert.ok(invocation.args.includes('--push'));
    assert.ok(invocation.args.includes('--target'));
    assert.ok(invocation.args.includes('artifact'));
    assert.doesNotMatch(invocation.args.join(' '), /--load/);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('prepares a verified OCI archive export without loading or pushing the image', async () => {
  const data = await fixture();
  const output = join(data.root, 'archives');
  await mkdir(output);
  const archive = join(output, 'demo.oci.tar');
  try {
    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'local/forge/demo:haswell',
      ociArchive: archive,
      buildContexts: {
        runtime: data.runtime,
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
      cwd: data.root,
    });
    assert.equal(invocation.output_mode, 'oci-archive');
    assert.equal(invocation.oci_archive, archive);
    assert.ok(invocation.args.includes('--output'));
    assert.ok(invocation.args.includes('type=oci,dest=' + archive + ',name=local/forge/demo:haswell,compression=gzip'));
    assert.doesNotMatch(invocation.args.join(' '), /--load|--push/);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('exports and verifies a gzip-compressed OCI archive end to end', async () => {
  const data = await fixture();
  const output = join(data.root, 'archives');
  await mkdir(output);
  const archivePath = join(output, 'demo.oci.tar.gz');
  const rawArchive = tinyOciArchive();
  const invocation = await prepareReferenceImageBuild({
    contextDirectory: data.context,
    tag: 'local/forge/demo:generic',
    ociArchive: archivePath,
    buildContexts: {
      runtime: data.runtime,
      'runtime-dev': data.runtime,
      spoa: data.runtime,
    },
    cwd: data.root,
  });
  const child = new EventEmitter();
  try {
    const result = await executeReferenceImageBuild(invocation, {
      stdio: 'ignore',
      spawnImpl: () => {
        queueMicrotask(() => {
          writeFile(invocation.oci_archive_source, rawArchive)
            .then(() => child.emit('close', 0, null), (error) => child.emit('error', error));
        });
        return child;
      },
    });
    const compressed = await readFile(archivePath);
    assert.deepEqual(gunzipSync(compressed), rawArchive);
    assert.equal(result.oci_archive, archivePath);
    assert.equal(result.archive.compression, 'gzip');
    assert.equal(result.archive.archive_size, compressed.length);
    assert.equal(result.archive.uncompressed_archive_size, rawArchive.length);
    assert.equal(result.archive.uncompressed_archive_sha256, createHash('sha256').update(rawArchive).digest('hex'));
    assert.equal(result.archive.archive_sha256, createHash('sha256').update(compressed).digest('hex'));
    await assert.rejects(readFile(invocation.oci_archive_source), { code: 'ENOENT' });
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('does not replace an existing gzip archive when export is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-oci-gzip-existing-'));
  const source = join(root, 'image.oci.tar');
  const target = join(root, 'image.oci.tar.gz');
  const existing = Buffer.from('keep existing file');
  try {
    await writeFile(source, Buffer.from('raw archive'));
    await writeFile(target, existing);
    await assert.rejects(compressOciArchiveFile(source, target), { code: 'EEXIST' });
    assert.deepEqual(await readFile(target), existing);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prepares gzip-compressed OCI archive exports with a separate temporary TAR path', async () => {
  const data = await fixture();
  const output = join(data.root, 'archives');
  await mkdir(output);
  const archive = join(output, 'demo.oci.tar.gz');
  try {
    const invocation = await prepareReferenceImageBuild({
      contextDirectory: data.context,
      tag: 'local/forge/demo:haswell',
      ociArchive: archive,
      buildContexts: {
        runtime: data.runtime,
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
      cwd: data.root,
    });
    assert.equal(invocation.oci_archive, archive);
    assert.equal(invocation.oci_archive_compression, 'gzip');
    assert.notEqual(invocation.oci_archive_source, archive);
    assert.ok(invocation.oci_archive_source.endsWith('.tar'));
    assert.ok(invocation.args.some((arg) => arg.includes('dest=' + invocation.oci_archive_source + ',name=local/forge/demo:haswell,compression=gzip')));
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('compresses an OCI TAR to a gzip file without changing its contents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-oci-gzip-'));
  const source = join(root, 'image.oci.tar');
  const target = join(root, 'image.oci.tar.gz');
  const bytes = Buffer.alloc(512 * 32, 0x5a);
  try {
    await writeFile(source, bytes);
    const result = await compressOciArchiveFile(source, target);
    const compressed = await readFile(target);
    assert.deepEqual(gunzipSync(compressed), bytes);
    assert.equal(result.archive_size, compressed.length);
    assert.match(result.archive_sha256, /^[a-f0-9]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects unsafe, existing or combined OCI archive outputs', async () => {
  const data = await fixture();
  const output = join(data.root, 'archives');
  await mkdir(output);
  const existing = join(output, 'exists.oci.tar');
  await writeFile(existing, 'already here');
  const contexts = { runtime: data.runtime, 'runtime-dev': data.runtime, spoa: data.runtime };
  try {
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context, tag: 'local/forge/demo:latest',
        ociArchive: existing, buildContexts: contexts,
      }),
      /already exists/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context, tag: 'local/forge/demo:latest',
        ociArchive: join(data.root, 'missing', 'demo.oci.tar'), buildContexts: contexts,
      }),
      /parent must be an existing real directory/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context, tag: 'local/forge/demo:latest',
        ociArchive: join(output, 'bad,name.oci.tar'), buildContexts: contexts,
      }),
      /must not contain a comma/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context, tag: 'local/forge/demo:latest',
        push: true, ociArchive: join(output, 'push.oci.tar'), buildContexts: contexts,
      }),
      /Choose either --push or --oci-archive/,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('rejects missing or unused named contexts rather than building an incomplete reference', async () => {
  const data = await fixture();
  try {
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        buildContexts: { runtime: 'docker-image://localhost/forge/runtime:tag' },
      }),
      /Missing named build context\(s\): runtime-dev, spoa/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        buildContexts: {
          runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
          typo: data.runtime,
        },
      }),
      /Unused named build context\(s\): typo/,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('rejects unsafe aliases, unsupported context URI schemes and symlink directories', async () => {
  const data = await fixture();
  const linked = join(data.root, 'runtime-link');
  try {
    await symlink(data.runtime, linked);
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        buildContexts: {
          runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': linked,
        },
      }),
      /real directory/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        buildContexts: {
          runtime: 'https://example.test/context.tar',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
        },
      }),
      /unsupported URI scheme/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        buildContexts: {
          Runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
        },
      }),
      /Invalid named build context/,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('validates image tag, platform, Containerfile, and target', async () => {
  const data = await fixture();
  try {
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'contains spaces',
        buildContexts: {
          runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
        },
      }),
      /unsupported characters/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        platform: 'linux/arm64',
        buildContexts: {
          runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
        },
      }),
      /only linux\/amd64/,
    );
    await assert.rejects(
      prepareReferenceImageBuild({
        contextDirectory: data.context,
        tag: 'local/forge/demo:latest',
        target: '../unsafe',
        buildContexts: {
          runtime: 'docker-image://localhost/forge/runtime:tag',
          'runtime-dev': data.runtime,
          spoa: data.runtime,
        },
      }),
      /Build target contains unsupported characters/,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});


test('executes Buildx with argv and shell execution disabled', async () => {
  const child = new EventEmitter();
  let spawned;
  const invocation = {
    command: 'docker',
    args: ['buildx', 'build', '--tag', 'local/forge/demo:generic'],
    context_directory: '/tmp/generated-reference',
    tag: 'local/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'load',
    containerfile: '/tmp/generated-reference/Containerfile',
    required_build_contexts: [],
    build_contexts: {},
  };
  const resultPromise = executeReferenceImageBuild(invocation, {
    stdio: 'ignore',
    spawnImpl: (command, args, options) => {
      spawned = { command, args, options };
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
  });
  const result = await resultPromise;
  assert.equal(spawned.command, 'docker');
  assert.deepEqual(spawned.args, invocation.args);
  assert.equal(spawned.options.shell, false);
  assert.equal(spawned.options.stdio, 'ignore');
  assert.equal(spawned.options.cwd, invocation.context_directory);
  assert.equal(result.status, 'built');
  assert.equal(result.tag, invocation.tag);
});

test('reports non-zero Buildx exits as failed image builds', async () => {
  const child = new EventEmitter();
  const invocation = {
    command: 'docker',
    args: ['buildx', 'build'],
    context_directory: '/tmp/generated-reference',
    tag: 'local/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'load',
    containerfile: '/tmp/generated-reference/Containerfile',
    required_build_contexts: [],
    build_contexts: {},
  };
  await assert.rejects(
    executeReferenceImageBuild(invocation, {
      spawnImpl: () => {
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      },
    }),
    /Docker Buildx image build failed \(exit code 1\)/,
  );
});

test('removes a partial OCI archive when Buildx exits unsuccessfully', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-image-builder-archive-cleanup-'));
  const archive = join(root, 'partial.oci.tar');
  await writeFile(archive, 'partial archive');
  const child = new EventEmitter();
  const invocation = {
    command: 'docker',
    args: ['buildx', 'build', '--output', 'type=oci'],
    context_directory: root,
    tag: 'local/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'oci-archive',
    oci_archive: archive,
    containerfile: join(root, 'Containerfile'),
    required_build_contexts: [],
    build_contexts: {},
  };
  try {
    await assert.rejects(
      executeReferenceImageBuild(invocation, {
        spawnImpl: () => {
          queueMicrotask(() => child.emit('close', 1, null));
          return child;
        },
      }),
      /Docker Buildx image build failed \(exit code 1\)/,
    );
    await assert.rejects(readFile(archive), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('removes an OCI archive when post-build verification fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-image-builder-archive-invalid-'));
  const archive = join(root, 'invalid.oci.tar');
  await writeFile(archive, 'not an OCI archive');
  const child = new EventEmitter();
  const invocation = {
    command: 'docker',
    args: ['buildx', 'build', '--output', 'type=oci'],
    context_directory: root,
    tag: 'local/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'oci-archive',
    oci_archive: archive,
    containerfile: join(root, 'Containerfile'),
    required_build_contexts: [],
    build_contexts: {},
  };
  try {
    await assert.rejects(
      executeReferenceImageBuild(invocation, {
        spawnImpl: () => {
          queueMicrotask(() => child.emit('close', 0, null));
          return child;
        },
      }),
      /OCI archive verification failed/,
    );
    await assert.rejects(readFile(archive), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('prepares Podman build, push and OCI archive commands with named contexts', async () => {
  const data = await fixture();
  const output = join(data.root, 'archives');
  await mkdir(output);
  const archive = join(output, 'demo.oci.tar');
  try {
    const invocation = await prepareReferenceImageBuild({
      engine: 'podman',
      contextDirectory: data.context,
      tag: 'registry.example.test/forge/demo:generic',
      buildArgs: ['BUILD_JOBS=4', 'CPU_TARGET=generic'],
      buildContexts: {
        runtime: 'docker-image://localhost/forge/runtime:generic',
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
      ociArchive: archive,
      cwd: data.root,
    });
    assert.equal(invocation.engine, 'podman');
    assert.equal(invocation.command, 'podman');
    assert.equal(invocation.args[0], 'build');
    assert.ok(invocation.args.includes('--format'));
    assert.ok(invocation.args.includes('oci'));
    assert.ok(invocation.args.includes('--platform'));
    assert.ok(invocation.args.includes('linux/amd64'));
    assert.ok(invocation.args.includes('BUILD_JOBS=4'));
    assert.ok(invocation.args.includes('CPU_TARGET=generic'));
    assert.ok(invocation.args.includes('runtime=docker-image://localhost/forge/runtime:generic'));
    assert.deepEqual(invocation.follow_up, [{
      command: 'podman',
      args: ['save', '--format', 'oci-archive', '--output', archive, 'registry.example.test/forge/demo:generic'],
      failure_label: 'Podman OCI archive export',
      start_label: 'Podman',
    }]);

    const push = await prepareReferenceImageBuild({
      engine: 'podman',
      contextDirectory: data.context,
      tag: 'registry.example.test/forge/demo:generic',
      push: true,
      buildContexts: {
        runtime: data.runtime,
        'runtime-dev': data.runtime,
        spoa: data.runtime,
      },
    });
    assert.equal(push.output_mode, 'push');
    assert.deepEqual(push.follow_up[0].args, [
      'push', '--format', 'oci', 'registry.example.test/forge/demo:generic',
    ]);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('executes Podman build and push steps sequentially without a shell', async () => {
  const spawned = [];
  const invocation = {
    engine: 'podman',
    command: 'podman',
    args: ['build', '--format', 'oci'],
    context_directory: '/tmp/generated-reference',
    tag: 'registry.example.test/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'push',
    containerfile: '/tmp/generated-reference/Containerfile',
    required_build_contexts: [],
    build_contexts: {},
    failure_label: 'Podman image build',
    start_label: 'Podman',
    follow_up: [{
      command: 'podman',
      args: ['push', '--format', 'oci', 'registry.example.test/forge/demo:generic'],
      failure_label: 'Podman image push',
      start_label: 'Podman',
    }],
  };
  const result = await executeReferenceImageBuild(invocation, {
    stdio: 'ignore',
    spawnImpl: (command, args, options) => {
      const child = new EventEmitter();
      spawned.push({ command, args, options });
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned.map((item) => item.args), [
    ['build', '--format', 'oci'],
    ['push', '--format', 'oci', 'registry.example.test/forge/demo:generic'],
  ]);
  assert.ok(spawned.every((item) => item.command === 'podman'));
  assert.ok(spawned.every((item) => item.options.shell === false));
  assert.equal(result.engine, 'podman');
  assert.equal(result.output_mode, 'push');
});


test('routes image engine output to stderr by default so CLI JSON stays clean', async () => {
  let spawned;
  await executeReferenceImageBuild({
    engine: 'podman',
    command: 'podman',
    args: ['build', '--format', 'oci'],
    context_directory: '/tmp/generated-reference',
    tag: 'localhost/forge/demo:generic',
    platform: 'linux/amd64',
    output_mode: 'load',
    required_build_contexts: [],
    build_contexts: {},
  }, {
    spawnImpl: (command, args, options) => {
      spawned = { command, args, options };
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.deepEqual(spawned.options.stdio, ['inherit', 2, 2]);
  assert.equal(spawned.options.shell, false);
});
