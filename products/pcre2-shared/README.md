# OpenResty-compatible shared PCRE2 10.49 provider

A separate shared-library provider for APISIX Runtime 1.4.3 / OpenResty 1.31.8.1. This is not the static PCRE2 provider used by HAProxy.

## Pinned inputs and profile

- PCRE2 10.49 source archive, SHA-256 `53c156e1ba416a20da8e65395daa132da0d80e76910424caca3fcdae7831d384`.
- Target: linux/amd64, generic x86-64 baseline.
- 8-bit library only; 16-bit and 32-bit libraries disabled.
- Shared library only; static archive disabled.
- Unicode and JIT enabled.
- Upstream `make check` is required.

The runtime profile uses the same OpenResty prefix expected by the matching runtime product: `/usr/local/openresty/pcre2`. OpenResty is configured with PCRE JIT enabled and links against this exact shared provider.

## Artifact interface

- Development headers, `pcre2-config`, diagnostic tools and shared link library under `/opt/forge/artifacts/development/usr/local/openresty/pcre2`.
- Runtime `libpcre2-8.so.0` and its symlinks under `/opt/forge/artifacts/runtime/usr/local/openresty/pcre2/lib`.
- Build provenance at `/opt/forge/metadata.json`.
- BSD license at `/opt/forge/licenses/pcre2/LICENCE.md`.

Do not substitute the static HAProxy PCRE2 provider: its linkage and installation contract are intentionally different.
