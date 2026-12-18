# Forge application

Forge is a small Node.js CLI and local API for producing CPU-profiled build contexts and images from the existing product references.

## Requirements

- Node.js 26.15.0 or newer.
- Podman for the default image engine, or Docker Buildx when selected explicitly.
- A Linux x86-64 build host for the current reference corpus.

## Generate a reference

Generate one product:

```sh
node forge-app/src/cli.js generate \
  --product haproxy \
  --cpu-profile generic \
  --output ./generated/haproxy
```

Generate every valid reference into its own product subdirectory:

```sh
node forge-app/src/cli.js generate \
  --cpu-profile generic \
  --output ./generated/all
```

Omit `--product` for batch generation. Forge skips invalid manifests and product directories without a regular top-level `Containerfile`, and reports both groups in its JSON result. Generated output must be outside the source `products/` directory in both single-product and batch modes. Single-product generation retains the selected reference's output directory shape.

Generation never changes the source product. It copies the complete reference directory, applies only the recognized CPU-tuning substitutions in the root `Containerfile` and top-level `build.sh`, and writes a sibling `.forge-generation.json` report with source/generated Containerfile hashes and changed-file details. Nested files remain byte-for-byte copies.

## Build an image

```sh
node forge-app/src/cli.js image \
  --context ./generated/haproxy \
  --tag local/forge/haproxy:generic \
  --oci-archive ./dist/haproxy-generic.oci.tar.gz
```

Podman is the default engine. Use `--engine buildx` to select Docker Buildx. The command also supports named build contexts (`--build-contexts FILE`), repeatable build arguments (`--build-arg NAME=VALUE`), build targets, registry push and OCI archive export. Push and archive output are mutually exclusive. A `.tar.gz` output suffix creates a gzip-compressed OCI archive; `.tar` keeps the raw TAR layout.

Forge invokes the selected engine without a shell. Before reporting a successful OCI export, it verifies the OCI layout, referenced blob digests, layer DiffIDs and the linux/amd64 image configuration. The verifier also supports required-path and SONAME checks in the merged root filesystem where a workflow needs them.

Products requiring external named contexts must be provided those contexts with aliases matching the Containerfile. Forge detects aliases used by `FROM` (including `ARG`-expanded `FROM`), `COPY`/`ADD --from`, and `RUN --mount=from` instructions. Buildx accepts local directories, `docker-image://` references, and `oci-layout://` OCI layout references; Podman currently supports local directories and `docker-image://` references. The API accepts image-backed named contexts only.

## Local API

Start the authenticated, loopback-only API:

```sh
export FORGE_API_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
node forge-app/src/cli.js serve --workspace ./forge-output/generated --port 8765
```

The server binds only to `127.0.0.1`. Its single route is `POST /v1/images`. Send a bearer token and JSON body:

```sh
curl -X POST \
  -H "Authorization: Bearer $FORGE_API_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary '{
    "product": "zlib-shared",
    "cpu_profile": "generic",
    "tag": "local/forge/zlib-shared:generic",
    "oci_archive": true
  }' \
  http://127.0.0.1:8765/v1/images
```

The API accepts the product, CPU profile, image tag, engine, platform, named image contexts, optional target, and either push or OCI archive output. Setting `oci_archive` to `true` writes a gzip-compressed `.oci.tar.gz` into the configured workspace. The API does not accept host paths, shell commands or arbitrary build arguments. Generated contexts and OCI archives stay inside the configured workspace.

## Inspect available references and profiles

```sh
node forge-app/src/cli.js doctor
node forge-app/src/cli.js catalogue
node forge-app/src/cli.js profiles
```

The generic CPU profile is the portable default. An optimized profile selects compiler tuning inputs; it is not proof that the target hardware supports that profile. Current image builds target linux/amd64.

## Development checks

From the repository root:

```sh
npm --prefix forge-app run check
```

Forge uses Node.js built-ins only; there are no external npm runtime dependencies.

## Scope

Forge creates Containerfiles/build contexts and builds images from the source-controlled references. It does not deploy services, orchestrate System Atlas runtime components, or implement a system control plane. Build planning, dependency scheduling and durable job management are outside this application's current scope.
