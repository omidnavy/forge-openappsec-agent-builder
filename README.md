# System Atlas Factory Forge

Forge is a Node.js CLI/API that creates CPU-profiled build contexts and images from the existing, source-controlled product references.

Its primary workflow is intentionally small:

1. Select a product and CPU profile.
2. Generate a separate copy of the existing reference build context.
3. Build the image, load it locally, push it to a registry, or export a verified OCI archive.

## Quick start

Requirements: Node.js 26.15.0 or newer and Podman for the default image engine. Docker Buildx is also supported through `--engine buildx`; use a BuildKit `docker-container` builder for OCI archive exports with that engine.

Run from the repository root:

```sh
mkdir -p ./dist
node forge-app/src/cli.js --help
node forge-app/src/cli.js catalogue
node forge-app/src/cli.js profiles

node forge-app/src/cli.js generate \
  --product zlib-shared \
  --cpu-profile generic \
  --output ./generated/zlib

# Generate every valid reference into its own product subdirectory
node forge-app/src/cli.js generate \
  --cpu-profile generic \
  --output ./generated/all

node forge-app/src/cli.js image \
  --context ./generated/zlib \
  --tag local/forge/zlib-shared:generic \
  --oci-archive ./dist/zlib-shared-generic.oci.tar.gz
```

The `generate` command copies the selected reference to a new directory and applies recognized CPU tuning substitutions. It does not modify the source product. The root Containerfile and top-level `build.sh` are eligible for substitutions; nested source and helper scripts remain byte-for-byte copies. Omit `--product` to generate every valid reference product under the requested output directory, with one subdirectory per product. Invalid catalogue entries and directories without a regular top-level `Containerfile` are reported as skipped.

The `image` command uses Podman by default and invokes it without a shell. Its default output mode leaves the image in local container storage. Use `--engine buildx` to select Docker Buildx, `--push` to publish to a registry, or `--oci-archive FILE` to export an OCI image-layout archive. These output modes are mutually exclusive. Use a `.tar.gz` suffix for a gzip-compressed archive, or `.tar` for an uncompressed TAR. Forge verifies the OCI layout, referenced blob digests, layer DiffIDs, and linux/amd64 image configuration before writing the final archive.

Products that use external named build contexts require a JSON file supplied with `--build-contexts FILE`. The aliases must match the generated Containerfile; unused or missing contexts are rejected. The API accepts only named image references for build contexts and stores generated output beneath its configured workspace.

For full CLI, API, and build-context details, see [forge-app/README.md](forge-app/README.md).

## Reference corpus

The source-controlled product catalogue is indexed in [products/README.md](products/README.md). The reference directories remain authoritative for product-specific Containerfiles, build scripts, pinned source/dependency locks, build interfaces, runtime contracts and validation instructions.

The references are the inputs to Forge, not generated outputs. OCI archives, images, CI logs and caches are validation/distribution artifacts; they do not replace the source-controlled product definitions.

## CPU profiles and platform scope

The current image builder targets `linux/amd64`. Forge profiles select explicit x86 CPU/compiler tuning inputs; it does not use `-march=native`. A generated profile is only a build-context transformation. It does not prove that the target hardware supports that profile or that the resulting image has passed runtime validation on every compatible CPU. Check the target host's CPU and operating-system state independently before deploying an optimized image; runtime compatibility assessment is outside Forge's current scope.

The generic reference definitions remain the reproducible starting point. Optimized profiles require their own builds and runtime validation before being treated as production-ready.

## Scope

Forge is the **reference Containerfile and image factory**. It does not deploy services, configure gateways, orchestrate runtime components, or implement the System Atlas control plane. Those are separate future System Atlas responsibilities.

The authenticated loopback image API is an alternate entry point for the same generate-and-build workflow. Build planning, dependency DAG orchestration, durable jobs and runtime attestation are outside this application's scope.
