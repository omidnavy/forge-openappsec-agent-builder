# RE2 reference artifact

This is a reusable, independently built RE2 provider. CrowdSec consumes this artifact instead of compiling RE2 inside its own product build.

## Pinned source

- Upstream: https://github.com/google/re2
- Tag: `2023-03-01`
- Archive: `https://github.com/google/re2/archive/2023-03-01.tar.gz`
- SHA-256: `7a9a4824958586980926a300b4717202485c4b4115ac031822e29aa4ef207e48`
- License: BSD-3-Clause

Place the verified archive at `products/re2/sources/re2-2023-03-01.tar.gz`. Forge verifies the checksum again inside the build.

## Build

The provider uses the same digest-pinned Debian Trixie Go builder image as the CrowdSec Engine consumer. This keeps the C++ toolchain and standard-library ABI aligned between the provider and consumer.

```sh
podman build \
  --tag localhost/forge/re2:2023-03-01-generic \
  --file products/re2/Containerfile \
  products/re2/
```

The build runs the upstream RE2 test suite and exports only a static development interface.

## Artifact interface

The provider is not a runnable service. Its OCI image contains:

| Path | Contents |
|---|---|
| `/opt/forge/artifacts/development/usr/local/include/re2/` | RE2 headers |
| `/opt/forge/artifacts/development/usr/local/lib/libre2.a` | Static library |
| `/opt/forge/artifacts/development/usr/local/lib/pkgconfig/re2.pc` | pkg-config metadata |
| `/opt/forge/metadata.json` | Source, compiler, target and build metadata |
| `/opt/forge/licenses/re2/LICENSE` | Upstream license |

No shared `libre2.so` is exported. Consumers copy the development interface into their build environment and link the static archive. The artifact is target-specific: this reference build is `linux/amd64`, generic CPU.

## Compatibility contract

Reuse requires matching architecture, CPU target, C++ ABI/toolchain assumptions, compiler flags and consumer linkage. A different target or materially different C++ toolchain must be treated as a distinct provider artifact, not silently reused.
