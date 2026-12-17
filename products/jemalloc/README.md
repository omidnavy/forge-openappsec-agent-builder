# jemalloc reference artifact

This is the first dependency artifact in the HAProxy 3.4 reference-build closure.

## Pinned source

- Upstream: https://github.com/jemalloc/jemalloc
- Release: `5.4.0`
- Archive: `jemalloc-5.4.0.tar.bz2`
- SHA-256: `200776fac271093e7c2f21edd6d62657ecd2be578d9328633f2a86bfa6ef4f1d`
- Upstream tag commit: `7a34f18502e7b222724097cdcd499b437d189acc`
- jemalloc build-version string: `5.4.0-0-g7a34f18502e7b222724097cdcd499b437d189acc`
- Release page: https://github.com/jemalloc/jemalloc/releases/tag/5.4.0

The release archive is verified before extraction. An archive placed in this directory's `sources/` folder is used before any network download, enabling an offline source workflow.

## Build

From the repository root:

```sh
podman build \
  --tag localhost/forge/jemalloc:5.4.0-generic \
  --file products/jemalloc/Containerfile \
  products/jemalloc/
```

The build uses a digest-pinned Debian Trixie slim base and a timestamped Debian snapshot for bootstrap packages. The default CPU target is generic: no `-march=native` is used.

A CPU-specialized build passes the CPU tuning explicitly. For example, on an x86-64 build:

```sh
podman build \
  --build-arg CPU_TARGET=x86-64-v3 \
  --build-arg 'CPU_CFLAGS=-march=x86-64-v3 -mtune=generic' \
  --tag localhost/forge/jemalloc:5.4.0-x86-64-v3 \
  --file products/jemalloc/Containerfile \
  products/jemalloc/
```

The selected `--platform` must match the target architecture. This reference Containerfile does not yet implement cross-compilation.

To build fully offline, place the verified archive at:

```text
products/jemalloc/sources/jemalloc-5.4.0.tar.bz2
```

Then run the same Podman command in an environment that already has the pinned base image and bootstrap packages available. Source-offline mode does not by itself make a cold build independent of the container image and Debian package caches.

## Artifact interface

The final OCI image is an artifact provider, not a runnable jemalloc service. It uses `scratch` and exposes two filesystem interfaces:

| Path inside provider image | Contents |
|---|---|
| `/opt/forge/artifacts/development/` | Headers, static libraries, shared libraries/linker symlinks, pkg-config metadata, and jemalloc build utilities |
| `/opt/forge/artifacts/runtime/` | Versioned jemalloc shared-library files and SONAME symlinks |

Both interfaces are rooted so consumers can copy them to `/`:

```dockerfile
FROM localhost/forge/jemalloc:5.4.0-generic AS jemalloc

FROM debian:trixie-slim AS builder
COPY --from=jemalloc /opt/forge/artifacts/development/ /
```

A final runtime image should copy only the runtime interface:

```dockerfile
COPY --from=jemalloc /opt/forge/artifacts/runtime/ /
```

The provider also contains:

- `/opt/forge/metadata.json`: source hash, target identity, toolchain, build flags, and artifact paths.
- `/opt/forge/licenses/jemalloc/COPYING`: upstream license text.

## Build controls

| Build argument | Default | Purpose |
|---|---|---|
| `BUILD_BASE_IMAGE` | Debian Trixie slim digest | Pinned build base |
| `DEBIAN_SNAPSHOT` | `20261209T000000Z` | Debian package snapshot |
| `JEMALLOC_VERSION` | `5.4.0` | Upstream release/archive version |
| `JEMALLOC_VERSION_FULL` | `5.4.0-0-g7a34f18502e7b222724097cdcd499b437d189acc` | Exact upstream version string passed to jemalloc's configure script |
| `JEMALLOC_SHA256` | Published 5.4.0 SHA-256 | Source integrity |
| `JEMALLOC_SOURCE_URL` | Derived from version | Optional upstream/mirror URL |
| `CPU_TARGET` | `generic` | Human-readable target identity |
| `CPU_CFLAGS` | Empty | Explicit architecture tuning |
| `BASE_CFLAGS` | Release/hardening baseline | C and C++ baseline flags |
| `CFLAGS_EXTRA`, `CXXFLAGS_EXTRA` | Empty | Additional compiler flags |
| `LDFLAGS_EXTRA` | `-pthread` | Additional linker flags |
| `BUILD_JOBS` | `1` | Parallel build jobs |
| `RUN_TESTS` | `1` | Run upstream `make check` |

Changing a release requires changing its source checksum and exact upstream version string as well. A CPU-specialized artifact must never be labelled generic.

## Validation status

This file is a reference Containerfile. It has not yet been executed by Podman in the target Debian 13 host. The first successful build must record the Podman version, selected platform, resulting image digest, upstream test result, library SONAME, exported symbols, and a downstream link/runtime smoke test before this artifact is considered proven.
