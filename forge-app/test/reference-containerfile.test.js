import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateReferenceBuildContext } from '../src/reference-containerfile.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forge-reference-generator-'));
  const productRoot = join(root, 'product');
  await mkdir(join(productRoot, 'sources'), { recursive: true });
  const containerfile = [
    'ARG CPU_TARGET=generic',
    'ARG CPU_CFLAGS=',
    'ENV FORGE_CPU_CFLAGS="-march=x86-64 -mtune=generic"',
    'RUN case "\${CPU_TARGET}" in generic) echo "-march=x86-64 -mtune=generic" ;; *) exit 1 ;; esac',
    'RUN test "$CPU_TARGET" = "generic"',
    'ENV GOOS=linux GOARCH=amd64',
    'ENV CGO_ENABLED=1',
    'ENV RUSTFLAGS="-C target-cpu=x86-64 -C link-arg=-Wl,-z,now"',
    '',
  ].join('\n');
  const buildScript = [
    'CPU_TARGET=\${CPU_TARGET:-generic}',
    'case "$CPU_TARGET" in',
    '  generic) cpu_flags="-march=x86-64 -mtune=generic" ;;',
    '  *) exit 1 ;;',
    'esac',
    '',
  ].join('\n');
  await writeFile(join(productRoot, 'Containerfile'), containerfile);
  await writeFile(join(productRoot, 'build.sh'), buildScript, { mode: 0o755 });
  await writeFile(join(productRoot, 'source.lock'), '{"source":"pinned"}\n');
  await writeFile(join(productRoot, 'sources', 'source.tar'), Buffer.from([0, 1, 2, 255]));
  return { root, productRoot, containerfile, buildScript };
}

test('generates a separate reference context with GCC, Rust, Go and CPU_TARGET tuning', async () => {
  const data = await fixture();
  const output = join(data.root, 'generated-haswell');
  try {
    const result = await generateReferenceBuildContext({
      productRoot: data.productRoot,
      productId: 'demo',
      profileId: 'haswell',
      outputDirectory: output,
    });
    const containerfile = await readFile(join(output, 'Containerfile'), 'utf8');
    const buildScript = await readFile(join(output, 'build.sh'), 'utf8');
    assert.match(containerfile, /ARG CPU_TARGET=haswell/);
    assert.match(containerfile, /ARG CPU_CFLAGS="-march=haswell -mtune=haswell"/);
    assert.match(containerfile, /ENV FORGE_CPU_CFLAGS="-march=haswell -mtune=haswell"/);
    assert.match(containerfile, /haswell\) echo "-march=haswell -mtune=haswell"/);
    assert.match(containerfile, /RUN test "\$CPU_TARGET" = "haswell"/);
    assert.match(containerfile, /GOARCH=amd64 GOAMD64=v3/);
    assert.match(containerfile, /CGO_CFLAGS="-march=haswell -mtune=haswell"/);
    assert.match(containerfile, /target-cpu=haswell/);
    assert.match(buildScript, /CPU_TARGET=\$\{CPU_TARGET:-haswell\}/);
    assert.match(buildScript, /haswell\) cpu_flags="-march=haswell -mtune=haswell"/);
    assert.equal(await readFile(join(data.productRoot, 'Containerfile'), 'utf8'), data.containerfile);
    assert.equal(await readFile(join(data.productRoot, 'build.sh'), 'utf8'), data.buildScript);
    assert.deepEqual(await readFile(join(output, 'sources', 'source.tar')), Buffer.from([0, 1, 2, 255]));
    const metadata = JSON.parse(await readFile(result.metadata_file, 'utf8'));
    assert.equal(metadata.product, 'demo');
    assert.equal(metadata.cpu_profile, 'haswell');
    assert.equal(metadata.changed_files.length, 2);
    assert.match(metadata.generated_containerfile_sha256, /^[a-f0-9]{64}$/);
    assert.equal(result.containerfile, join(output, 'Containerfile'));
    assert.equal(result.metadata_file, output + '.forge-generation.json');
    await assert.rejects(readFile(join(output, 'forge-generation.json')), { code: 'ENOENT' });
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('generic generation retains the conservative generic tuning values', async () => {
  const data = await fixture();
  const output = join(data.root, 'generated-generic');
  try {
    await generateReferenceBuildContext({
      productRoot: data.productRoot,
      productId: 'demo',
      profileId: 'generic',
      outputDirectory: output,
    });
    const containerfile = await readFile(join(output, 'Containerfile'), 'utf8');
    assert.match(containerfile, /ARG CPU_TARGET=generic/);
    assert.match(containerfile, /ARG CPU_CFLAGS="-march=x86-64 -mtune=generic"/);
    assert.match(containerfile, /ENV FORGE_CPU_CFLAGS="-march=x86-64 -mtune=generic"/);
    assert.match(containerfile, /-march=x86-64 -mtune=generic/);
    assert.match(containerfile, /RUN test "\$CPU_TARGET" = "generic"/);
    assert.match(containerfile, /GOARCH=amd64 GOAMD64=v1/);
    assert.match(containerfile, /target-cpu=x86-64/);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('rejects symlinks in a reference context and cleans up the partial output', async () => {
  const data = await fixture();
  const output = join(data.root, 'generated');
  try {
    await symlink(join(data.productRoot, 'source.lock'), join(data.productRoot, 'sources', 'linked'));
    await assert.rejects(
      generateReferenceBuildContext({
        productRoot: data.productRoot,
        productId: 'demo',
        profileId: 'haswell',
        outputDirectory: output,
      }),
      /symlink/,
    );
    await assert.rejects(readFile(join(output, 'Containerfile')), { code: 'ENOENT' });
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('rejects nested output paths through symlinks without creating directories in the source tree', async () => {
  const data = await fixture();
  const linkedParent = join(data.root, 'linked-product-parent');
  try {
    await symlink(data.productRoot, linkedParent);
    await assert.rejects(
      generateReferenceBuildContext({
        productRoot: data.productRoot,
        productId: 'demo',
        profileId: 'haswell',
        outputDirectory: join(linkedParent, 'nested', 'generated'),
      }),
      /outside the reference product directory/,
    );
    await assert.rejects(access(join(data.productRoot, 'nested')), { code: 'ENOENT' });
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('refuses nested output paths inside the source product tree before creating parent directories', async () => {
  const data = await fixture();
  try {
    await assert.rejects(
      generateReferenceBuildContext({
        productRoot: data.productRoot,
        productsRoot: dirname(data.productRoot),
        productId: 'demo',
        profileId: 'haswell',
        outputDirectory: join(data.productRoot, 'nested', 'generated'),
      }),
      /outside the reference products directory/,
    );
    await assert.rejects(access(join(data.productRoot, 'nested')), { code: 'ENOENT' });
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('adds the selected architecture to references that expose CXXFLAGS directly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-reference-cxxflags-'));
  const productRoot = join(root, 'product');
  const output = join(root, 'generated');
  await mkdir(productRoot);
  try {
    await writeFile(join(productRoot, 'Containerfile'), [
      'ARG CPU_TARGET=generic',
      'ARG CXXFLAGS="-O3 -fPIC"',
      'RUN cmake -DCMAKE_CXX_FLAGS="${CXXFLAGS}" .',
      '',
    ].join('\n'));
    await generateReferenceBuildContext({
      productRoot,
      productId: 're2',
      profileId: 'haswell',
      outputDirectory: output,
    });
    const generated = await readFile(join(output, 'Containerfile'), 'utf8');
    assert.match(generated, /ARG CXXFLAGS="-O3 -fPIC -march=haswell -mtune=haswell"/);
    assert.doesNotMatch(generated, /-march=x86-64/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('preserves existing CPU_CFLAGS defaults when adding the selected target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-reference-cflags-'));
  const productRoot = join(root, 'product');
  const output = join(root, 'generated');
  await mkdir(productRoot);
  try {
    await writeFile(join(productRoot, 'Containerfile'), [
      'ARG CPU_TARGET=generic',
      'ARG CPU_CFLAGS="-O2 -pipe"',
      'RUN echo "${CPU_CFLAGS}"',
      '',
    ].join('\n'));
    await generateReferenceBuildContext({
      productRoot,
      productId: 'demo',
      profileId: 'haswell',
      outputDirectory: output,
    });
    const generated = await readFile(join(output, 'Containerfile'), 'utf8');
    assert.match(generated, /ARG CPU_CFLAGS="-O2 -pipe -march=haswell -mtune=haswell"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ISA-level profiles use generic tuning rather than inventing a microarchitecture tune target', async () => {
  const data = await fixture();
  const output = join(data.root, 'generated-x86-64-v3');
  try {
    await generateReferenceBuildContext({
      productRoot: data.productRoot,
      productId: 'demo',
      profileId: 'x86-64-v3',
      outputDirectory: output,
    });
    const containerfile = await readFile(join(output, 'Containerfile'), 'utf8');
    assert.match(containerfile, /ARG CPU_CFLAGS="-march=x86-64-v3 -mtune=generic"/);
    assert.match(containerfile, /target-cpu=x86-64-v3/);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});


test('only transforms the product root Containerfile and build.sh', async () => {
  const data = await fixture();
  const nested = join(data.productRoot, 'sources', 'nested');
  const output = join(data.root, 'generated');
  const nestedContainerfile = 'ARG CPU_TARGET=generic\nRUN echo "-march=x86-64 -mtune=generic"\n';
  const nestedBuildScript = 'CPU_TARGET=\${CPU_TARGET:-generic}\n';
  try {
    await mkdir(nested);
    await writeFile(join(nested, 'Containerfile'), nestedContainerfile);
    await writeFile(join(nested, 'build.sh'), nestedBuildScript);
    await generateReferenceBuildContext({
      productRoot: data.productRoot,
      productId: 'demo',
      profileId: 'haswell',
      outputDirectory: output,
    });
    assert.equal(await readFile(join(output, 'sources', 'nested', 'Containerfile'), 'utf8'), nestedContainerfile);
    assert.equal(await readFile(join(output, 'sources', 'nested', 'build.sh'), 'utf8'), nestedBuildScript);
    assert.match(await readFile(join(output, 'Containerfile'), 'utf8'), /ARG CPU_TARGET=haswell/);
    assert.match(await readFile(join(output, 'build.sh'), 'utf8'), /CPU_TARGET=\$\{CPU_TARGET:-haswell\}/);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});
