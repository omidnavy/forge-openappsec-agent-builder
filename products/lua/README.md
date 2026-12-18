# Lua reference artifact

This is the static Lua provider selected for HAProxy 3.4.9's embedded scripting feature.

## Pinned source

- Upstream: https://www.lua.org/
- Release: `5.5.1`
- Archive: `lua-5.5.1.tar.gz`
- SHA-256: `1c4b4068d67061f2a2231ad2b5422e77acea1487ea9890f6320af614f4373dce`
- Release date: 2026-07-24
- Official source/download: https://www.lua.org/ftp/lua-5.5.1.tar.gz

Lua's official build guide documents `make all test`, produces `liblua.a`, and supports installation into an explicit `INSTALL_TOP` path. Lua 5.5.1 is the current upstream release as of 2026-12-09.

HAProxy 3.4 introduced initial Lua 5.5 support; the initial announcement cautioned that testing coverage was limited. Therefore, 5.5.1 is our candidate for this target, but the HAProxy 3.4.9 compile and runtime integration tests are part of the proof requirement.

## Build

From the repository root:

```sh
podman build \
  --tag localhost/forge/lua:5.5.1-generic \
  --file products/lua/Containerfile \
  products/lua/
```

For a CPU-specialized build, use the same architecture and CPU target selected for the consuming HAProxy artifact. For example, on x86-64:

```sh
podman build \
  --build-arg CPU_TARGET=x86-64-v3 \
  --build-arg 'CPU_CFLAGS=-march=x86-64-v3 -mtune=generic' \
  --tag localhost/forge/lua:5.5.1-x86-64-v3 \
  --file products/lua/Containerfile \
  products/lua/
```

The `--platform` must match the target architecture. Cross-compilation is not implemented in this reference Containerfile.

For offline source builds, place `lua-5.5.1.tar.gz` in:

```text
products/lua/sources/lua-5.5.1.tar.gz
```

The pinned base image and Debian snapshot packages must also already be present or mirrored for a cold offline build.

## Artifact interface

Lua is provided as a static library. HAProxy links it into its own executable; this provider has no separate runtime shared library.

| Path inside provider image | Contents |
|---|---|
| `/opt/forge/artifacts/development/` | Headers under `usr/include/lua5.5/`, `liblua.a` under the target multiarch library directory, plus `lua5.5` and `luac5.5` developer tools |
| `/opt/forge/artifacts/runtime/` | Empty for this static-library provider |

Consume it in the HAProxy builder:

```dockerfile
FROM localhost/forge/lua:5.5.1-generic AS lua

FROM debian:trixie-slim AS haproxy-builder
COPY --from=lua /opt/forge/artifacts/development/ /
```

Then use explicit HAProxy build settings:

```make
USE_LUA=1 \
LUA_INC=/usr/include/lua5.5 \
LUA_LIB=/usr/lib/<target-multiarch> \
LUA_LIB_NAME=lua
```

Lua 5.5 changes include language and API differences from 5.4. Always rebuild HAProxy and any Lua C modules against the exact Lua provider; precompiled Lua bytecode is not assumed to be compatible across Lua versions.

The provider includes:

- `/opt/forge/metadata.json`: source checksum, target, toolchain, build flags, and consumer include/library contract.
- `/opt/forge/licenses/lua/`: upstream copyright/license material.

## Build controls

| Build argument | Default | Purpose |
|---|---|---|
| `BUILD_BASE_IMAGE` | Debian Trixie slim digest | Pinned build base |
| `DEBIAN_SNAPSHOT` | `20261209T000000Z` | Debian package snapshot |
| `LUA_VERSION` | `5.5.1` | Upstream release |
| `LUA_SHA256` | Published 5.5.1 SHA-256 | Source integrity |
| `LUA_SOURCE_URL` | Derived from version | Optional mirror URL |
| `CPU_TARGET` | `generic` | Human-readable target |
| `CPU_CFLAGS` | Empty | Explicit CPU-specific compiler flags |
| `BASE_CFLAGS`, `CFLAGS_EXTRA` | Release/hardening baseline | Lua's `MYCFLAGS` |
| `LDFLAGS_EXTRA` | Empty | Lua's `MYLDFLAGS` |
| `BUILD_JOBS` | `1` | Parallel build jobs |
| `RUN_TESTS` | `1` | Run upstream `make test` |

## Validation status

This is a reference Containerfile and has not yet been executed by Podman on the target Debian 13 host. A successful build must record the Podman version, platform, image digest, full build command lines, `make test` result, exported static archive, HAProxy 3.4.9 compile result, `haproxy -vv` Lua version, and a runtime test of an HAProxy Lua action/service.
