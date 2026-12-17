# PCRE2 reference artifact

This is the static regular-expression provider for the HAProxy 3.4.9 reference build.

## Pinned source

- Upstream: https://github.com/PCRE2Project/pcre2
- Release: `10.49`
- Archive: `pcre2-10.49.tar.bz2`
- SHA-256: `53c156e1ba416a20da8e65395daa132da0d80e76910424caca3fcdae7831d384`
- Release page: https://github.com/PCRE2Project/pcre2/releases/tag/pcre2-10.49

HAProxy recommends PCRE2. This provider builds only the 8-bit library used by HAProxy and produces a static archive. PCRE2's release tarball includes its generated `configure` script; the upstream instructions support `make check`.

## Build

From the repository root:

```sh
podman build \
  --tag localhost/forge/pcre2-static:10.49-generic-jit \
  --file products/pcre2-static/Containerfile \
  products/pcre2-static/
```

JIT is explicitly requested by default. If the selected compiler/architecture cannot build the JIT implementation, configuration/build must fail rather than silently produce an artifact that HAProxy's `USE_PCRE2_JIT=1` build would misrepresent.

For an architecture where JIT is not supported or not wanted, pass `--build-arg PCRE2_ENABLE_JIT=no` and do not enable HAProxy's PCRE2 JIT option for that product variant. The `auto` value asks PCRE2 to enable JIT only where its own configure probe supports it; the resulting metadata records whether JIT was actually enabled.

A CPU-specialized build passes the same architecture/CPU target used by downstream HAProxy. For example, on x86-64:

```sh
podman build \
  --build-arg CPU_TARGET=x86-64-v3 \
  --build-arg 'CPU_CFLAGS=-march=x86-64-v3 -mtune=generic' \
  --tag localhost/forge/pcre2-static:10.49-x86-64-v3-jit \
  --file products/pcre2-static/Containerfile \
  products/pcre2-static/
```

The selected `--platform` must match the target architecture. Cross-compilation is not implemented in this reference Containerfile.

For offline source builds, place `pcre2-10.49.tar.bz2` in:

```text
products/pcre2-static/sources/pcre2-10.49.tar.bz2
```

The digest-pinned base image and Debian snapshot packages must also already be present or mirrored for a cold offline build.

## Artifact interface

PCRE2 is built static-only for this product configuration. Its artifact is development-only; no PCRE2 runtime shared library is exported.

| Path inside provider image | Contents |
|---|---|
| `/opt/forge/artifacts/development/` | `pcre2.h`, `pcre2posix.h`, `libpcre2-8.a`, `libpcre2-posix.a`, `libpcre2-8.pc`, and `pcre2-config` |
| `/opt/forge/artifacts/runtime/` | Empty for this static-only provider |

Consume it as a static dependency during the HAProxy build:

```dockerfile
FROM localhost/forge/pcre2-static:10.49-generic-jit AS pcre2

FROM debian:trixie-slim AS haproxy-builder
COPY --from=pcre2 /opt/forge/artifacts/development/ /
```

Enable HAProxy's static PCRE2 and JIT integration with `USE_STATIC_PCRE2=1 USE_PCRE2_JIT=1` only when the corresponding provider metadata confirms `features.jit=true`.

The provider includes:

- `/opt/forge/metadata.json`: source hash, architecture, CPU target, static/shared selection, JIT status, toolchain, and build flags.
- `/opt/forge/licenses/pcre2/LICENCE.md` and `COPYING`: upstream license texts.

## Build controls

| Build argument | Default | Purpose |
|---|---|---|
| `BUILD_BASE_IMAGE` | Debian Trixie slim digest | Pinned build base |
| `DEBIAN_SNAPSHOT` | `20261209T000000Z` | Debian package snapshot |
| `PCRE2_VERSION` | `10.49` | Upstream release |
| `PCRE2_SHA256` | Published 10.49 SHA-256 | Source integrity |
| `PCRE2_SOURCE_URL` | Derived from version | Optional mirror URL |
| `CPU_TARGET` | `generic` | Human-readable target |
| `CPU_CFLAGS` | Empty | Explicit CPU-specific compiler flags |
| `BASE_CFLAGS`, `CFLAGS_EXTRA` | Release/hardening baseline | Compiler options |
| `BASE_LDFLAGS`, `LDFLAGS_EXTRA` | Empty | Additional linker options |
| `PCRE2_ENABLE_JIT` | `yes` | `yes`, `no`, or upstream-probed `auto` |
| `BUILD_JOBS` | `1` | Parallel build jobs |
| `RUN_TESTS` | `1` | Run upstream `make check` |

## Validation status

This is a reference Containerfile and has not yet been executed by Podman on the target Debian 13 host. A successful build must record the Podman version, platform, image digest, full configure/build command lines, `make check` result, whether JIT was actually enabled, the exported archive and public symbols, and a downstream HAProxy static-link smoke test.
