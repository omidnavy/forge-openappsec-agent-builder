# Vectorscan 5.4.14 provider

Source-built shared Vectorscan provider for consumers of the Hyperscan 5.4-compatible `libhs` API. The first intended consumer is Suricata 8.0.8 (Surita).

## Pinned source

- Upstream: https://github.com/VectorCamp/vectorscan
- Tag: `vectorscan/5.4.14`
- Immutable commit: `57b313cfe740395ccfeb902951d3805592be115f`
- GitHub reports the Vectorscan commit signature as valid (verified 2026-11-09).
- Pinned SIMDe submodule commit: `416091ebdb9e901b29d026633e73167d6353a0b0` (unsigned upstream submodule commit); its required SSE4.2 header is checked. The SIMDe MIT license and Debian Boost copyright notice are retained in the artifact.
- Target: generic `linux/amd64`, no `-march=native`.
- License: BSD-3-Clause.

## Build profile

Vectorscan is configured as a shared-only library with `FAT_RUNTIME=ON`. Its x86 dispatcher selects available implementations at runtime while retaining a generic x86-64 baseline. The build does not use host-native CPU tuning.

The provider runs Vectorscan's actual upstream CMake `unit` target (including `unit-hyperscan`) with a hard timeout; this is the target registered by the project, rather than relying on an empty CTest test registry. It also compiles/runs a small C API smoke test that uses `hs_compile`, `hs_alloc_scratch`, and `hs_scan`.

## Artifact interface

| Interface | Contents |
|---|---|
| Development | Headers, `libhs.pc`, shared linker symlinks and build metadata under `/usr/local/forge/vectorscan` |
| Runtime | `libhs.so*` and symlinks under `/usr/local/forge/vectorscan/lib` |

The artifact image is a filesystem provider, not a runnable daemon. A consuming product copies the development interface into its builder and only the runtime interface into its final image.

## Suricata integration boundary

Suricata's configure logic probes the `libhs` pkg-config module and the Hyperscan-compatible `hs.h` API. The matching Suricata product passes the exact include/library paths, verifies that Hyperscan support was enabled in `suricata --build-info`, and tests a real signature scan.

Vectorscan uses the pinned SIMDe submodule for its portable x86 runtime-dispatch build. SIMDe is not a separate Atlas runtime service. Vectorscan is not an enforcement engine and does not add NFQUEUE, AF_XDP, or firewall behavior to Suricata.

## Validation status

The reference is source-pinned and defines bounded upstream unit and C API checks. Its actual build status is recorded by the public execution workflow and the Suricata pull request; do not treat this definition alone as proof of a successful build.
