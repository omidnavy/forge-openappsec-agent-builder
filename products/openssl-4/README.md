# OpenSSL reference artifact

This is the OpenSSL provider selected for the initial HAProxy 3.4.9 build with Encrypted Client Hello (ECH) enabled.

## Version decision

- Upstream: https://github.com/openssl/openssl
- Release: `4.1.1`
- Archive: `openssl-4.1.1.tar.gz`
- SHA-256: `cb6a1080edd2f71fd0cf785d57df479fe67998aa166151f407cb50e50db8fc62`
- Release page: https://github.com/openssl/openssl/releases/tag/openssl-4.1.1

OpenSSL 4.1.1 is ECH-capable and is supported through 2027-11-23, but it is not LTS. OpenSSL 3.5.10 is the current LTS line through 2030-04-08, but it does not provide the ECH API selected for this HAProxy variant. For an LTS-only variant, use OpenSSL 3.5.10 and disable HAProxy ECH. Revisit this selection when OpenSSL 4.2 LTS becomes available.

## Build order

Build the matching jemalloc provider first:

```sh
podman build \
  --tag localhost/forge/jemalloc:5.4.0-generic \
  --file products/jemalloc/Containerfile \
  products/jemalloc/
```

Then export the provider's development interface as a local directory build context and build OpenSSL:

```sh
mkdir -p .build/jemalloc-development
jemalloc_container="$(podman create localhost/forge/jemalloc:5.4.0-generic /bin/true)"
podman cp "$jemalloc_container:/opt/forge/artifacts/development/." .build/jemalloc-development/
podman rm "$jemalloc_container"

podman build \
  --build-context jemalloc=.build/jemalloc-development \
  --build-arg JEMALLOC_PROVIDER_REF=localhost/forge/jemalloc:5.4.0-generic \
  --tag localhost/forge/openssl-4:4.1.1-generic \
  --file products/openssl-4/Containerfile \
  products/openssl-4/
```

The OpenSSL Containerfile consumes the named context as a local filesystem input. This avoids making a BuildKit container resolve a host-local image tag through a registry. The provider image remains the provenance identity recorded in OpenSSL metadata; the copied development interface is the actual build input.

For a CPU-specialized build, use the same architecture and CPU target in both artifacts. For example, an x86-64-v3 build should build jemalloc with `CPU_TARGET=x86-64-v3` and `CPU_CFLAGS=-march=x86-64-v3 -mtune=generic`, then export that exact provider's development interface to the `jemalloc` build context and set `JEMALLOC_PROVIDER_REF` to its provider tag; pass the same `CPU_TARGET` and `CPU_CFLAGS` to OpenSSL.

`OPENSSL_TARGET` must match the target architecture. The default `linux-x86_64` is for amd64. Set the appropriate OpenSSL Configure target for other architectures; cross-compilation is not implemented in this reference Containerfile.

## jemalloc integration

The builder copies the development interface from the exact jemalloc provider named by `JEMALLOC_PROVIDER_REF`; the matching interface is supplied through the local `jemalloc` named build context. It refreshes the Debian dynamic-loader cache after the copy so OpenSSL's own `dlopen()`-based shared-library tests can resolve the provider's SONAME. It sets `LDLIBS=-ljemalloc` for OpenSSL's shared-library link. After the upstream test suite passes, the Containerfile inspects the built `libcrypto.so` dynamic section and fails if it does not record a jemalloc dependency.

The OpenSSL runtime artifact deliberately does **not** contain a second copy of jemalloc. Its metadata records jemalloc as a dependency. A consuming product must copy both runtime interfaces:

```dockerfile
FROM localhost/forge/openssl-4:4.1.1-generic AS openssl
FROM localhost/forge/jemalloc:5.4.0-generic AS jemalloc

FROM debian:trixie-slim AS runtime
COPY --from=openssl /opt/forge/artifacts/runtime/ /
COPY --from=jemalloc /opt/forge/artifacts/runtime/ /
```

The ELF dependency check proves that libcrypto links to jemalloc; the first real build must still validate runtime symbol binding and exercise OpenSSL allocations. If application-level allocator callbacks are used instead, they must be installed before OpenSSL performs its first allocation.

## Configure policy

The default configuration carries forward the useful parts of the supplied test options, with upstream spelling and validation corrections:

- Threads and OpenSSL's default thread pool are enabled.
- kTLS and TCP Fast Open are enabled for Linux builds.
- The legacy provider, GOST, SRP, timestamping, SRTP, CMP, TLS compression, Certificate Transparency, and SSL trace are disabled.
- TLS 1.0 and TLS 1.1 protocol negotiation are disabled.
- OCSP is left enabled (it is already enabled by default).
- OpenSSL apps and test programs are **not** disabled; `make test` runs before installation.
- During `make test`, the build directory is prepended to `LD_LIBRARY_PATH` (preserving any existing value). This is needed by the shared-library loading tests, which call `dlopen()` with the build-tree library SONAMEs before those libraries are installed.
- The jemalloc runtime library is added first in `LD_PRELOAD` for the test processes so it is loaded at process startup. jemalloc 5.4.0 uses the initial-exec TLS model by default; loading it for the first time later through `dlopen()` can fail with `cannot allocate memory in static TLS block`. For this Linux build, the OpenSSL wrapper does not override `LD_PRELOAD`: its generic preload block is emitted only when linker flags contain `-rpath`, which this profile deliberately does not use. The Linux wrapper prepends the build directory to `LD_LIBRARY_PATH` and preserves the inherited environment. The Containerfile therefore exports jemalloc as the first `LD_PRELOAD` entry, asserts that exact entry is present, and tests both a standalone `dlopen()` probe and OpenSSL's own shared-library loader test. It does not patch upstream's wrapper. Compilation and validation are separate build layers so changes to the test harness reuse the compiled OpenSSL layer. This models downstream applications such as HAProxy linking jemalloc directly into the executable, so its TLS is established before OpenSSL is dynamically loaded. We deliberately do not use jemalloc's `--disable-initial-exec-tls` option: its upstream documentation warns that late loading can leave two malloc implementations operating in one process. See the [jemalloc 5.4.0 build-option documentation](https://github.com/jemalloc/jemalloc/blob/5.4.0/INSTALL.md#disable-initial-exec-tls).

The following supplied options were deliberately not carried forward:

- `enable-ocsp`: not a valid enable switch; OCSP is on by default.
- Bare `thread-pool` / `default-thread-pool` tokens are not accepted as affirmative feature switches by OpenSSL 4.1.1's `Configure` parser; they are interpreted as target arguments. Keep the explicit `enable-thread-pool` / `enable-default-thread-pool` forms in this pinned release.
- `enable-sctp`: use `sctp` if SCTP support is required; it is not selected by default for HAProxy.
- `enable-ec_nistp_64_gcc_128`: architecture/toolchain-gated; add only after its upstream constraints are satisfied.
- `no-apps` and `no-tests`: these disable the OpenSSL validation suite and are not used in Phase A.
- `no-uplink`: Windows-specific; omitted on Linux.
- `no-slh-dsa`, `no-ml-dsa`, and `no-ml-kem`: not documented Configure options in OpenSSL 4.1.1; do not carry them over from the 4.0.4 configuration.
- OpenSSL-internal preprocessor defines such as `OPENSSL_BUILDING_OPENSSL`, `OPENSSL_PIC`, `OPENSSL_USE_NODELETE`, and `L_ENDIAN`: left to upstream Configure.

## Artifact interface

| Path inside provider image | Contents |
|---|---|
| `/opt/forge/artifacts/development/` | Headers, static libraries, shared library files and linker symlinks, pkg-config/CMake metadata, and the OpenSSL command-line utility |
| `/opt/forge/artifacts/runtime/` | Versioned libcrypto/libssl shared libraries, OpenSSL provider modules if present, and config files under `etc/ssl/` (mapped to Debian's `/usr/lib/ssl` symlink target) |

The consuming runtime must also include the jemalloc runtime provider and a system trust store (for example Debian's `ca-certificates` package). The OpenSSL config files are placed under `/etc/ssl` so they coexist with Debian's `/usr/lib/ssl -> /etc/ssl` symlink instead of replacing that symlink with an artifact directory.

## Build controls

| Build argument | Default | Purpose |
|---|---|---|
| `JEMALLOC_PROVIDER_REF` | `localhost/forge/jemalloc:5.4.0-generic` | Provenance reference for the exact provider whose development interface is supplied as the `jemalloc` named build context |
| `BUILD_BASE_IMAGE` | Debian Trixie slim digest | Pinned build base |
| `DEBIAN_SNAPSHOT` | `20261209T000000Z` | Debian package snapshot |
| `OPENSSL_VERSION` | `4.1.1` | Upstream release |
| `OPENSSL_SHA256` | Published 4.1.1 SHA-256 | Source integrity |
| `OPENSSL_SOURCE_URL` | Derived from version | Optional mirror URL |
| `OPENSSL_TARGET` | `linux-x86_64` | OpenSSL Configure target |
| `OPENSSL_CONFIGURE_OPTIONS` | Documented default feature set | Space-separated Configure options |
| `CPU_TARGET` | `generic` | Human-readable CPU target |
| `CPU_CFLAGS` | Empty | Explicit CPU-specific compiler flags |
| `BASE_CFLAGS`, `CFLAGS_EXTRA` | Release/hardening baseline | Compiler options |
| `BASE_LDFLAGS`, `LDFLAGS_EXTRA` | RELRO/NOW/as-needed | Linker options |
| `LDLIBS_EXTRA` | Empty | Additional libraries beyond jemalloc |
| `BUILD_JOBS` | `1` | Parallel build jobs |
| `RUN_TESTS` | `1` | Run upstream `make test` |

For offline source builds, place `openssl-4.1.1.tar.gz` in `products/openssl-4/sources/`. A cold offline build additionally needs the digest-pinned base image and the Debian snapshot packages already cached or mirrored.

## Validation status

This is a reference Containerfile and has not yet been executed by Podman on the target Debian 13 host. A successful build must record the Podman version, target architecture, image digest, full Configure/build command lines, `make test` result, `readelf -d` dependencies, runtime symbol binding to jemalloc, and a downstream HAProxy link/runtime smoke test.
