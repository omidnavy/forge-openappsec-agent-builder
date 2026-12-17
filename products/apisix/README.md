# Apache APISIX 3.21.0 — source-built gateway application

This product packages the APISIX gateway application and its LuaRocks dependencies. It consumes the separately built APISIX Runtime 1.4.3 artifact; it does not rebuild OpenResty and does not use a Bitnami or upstream APISIX image.

## Pinned inputs

- Apache APISIX 3.21.0, source commit `07446140f87b475330ab86f280b94eaf2aeda020`.
- APISIX Runtime 1.4.3, source-built by the separate `apisix-runtime` product.
- LuaRocks 3.13.0, source commit `3421bedc2ce2b64e79530bb97497531b014899a8`.
- APISIX's `apisix-master-0.rockspec` from the pinned APISIX commit; its direct Lua dependency versions are therefore tied to that source revision.
- OpenSSL 3.5.10 and PCRE2 10.49 are the exact shared providers used by the OpenResty runtime.
- Brotli 1.2.1 and zlib 1.4 are independently source-built shared providers consumed by APISIX Lua dependencies; zlib 1.4 is also compiled statically into the matching OpenResty NGINX runtime.

The build resolves APISIX's pinned direct dependencies against the OpenResty-provided LuaJIT VM and exports distinct resolver and source records. `resolved-rocks.lock` is the installed name/version inventory. `resolved-rocks.graph.json` records the exact dependency selections made at LuaRocks' resolver boundary, including parent rock/version, runtime versus build dependency, selected version, provider and declared constraint; it also records build type, external dependencies and provided-rock metadata. The graph preserves parallel versions and identifies LuaJIT-provided dependencies as supplied by `apisix-runtime`. Source identity is captured during the actual fetch operation: Git checkouts record `HEAD` before LuaRocks deletes `.git`, while downloaded source archives are SHA-256 hashed before extraction (LuaRocks also checks any declared upstream MD5). When LuaRocks installs a packaged `.src.rock` directly, the exact downloaded source-rock archive is SHA-256 hashed before unpacking. `sourceFetches` preserves these fetch records, including versions later superseded and absent from the final installed tree; the companion `source-fetches.tsv` is retained in the development artifact for audit. Each installed rockspec is also hashed. This is stronger provenance, but not yet a reproducibility lock: external build inputs still need exact pins, and a clean deterministic replay with network access disabled must prove the complete dependency tree. This remains a hard merge gate. The APISIX root rock is handled separately because the product build checks out APISIX before invoking LuaRocks: its source identity is taken from `source.lock` and marked `product-source-lock`, not misrepresented as a LuaRocks fetch. The latest validated graph (workflow run `48990709697`) contains 82 installed rock versions across 75 names, 169 exact resolver events and 87 source identities. Its 12 Git source checkouts resolve to 12 distinct immutable commits; the APISIX root commit is separately pinned by `source.lock`. Seven selected dependency versions are absent from the final installed tree because they were superseded during resolution; all seven still have captured source identities. Six resolver events belong to parent versions that were themselves superseded. The LuaJIT VM is supplied by the separately pinned APISIX Runtime and is not an installable LuaRocks package.

## Build contract

The named BuildKit contexts are:
- `runtime`: the APISIX Runtime artifact's runtime filesystem.
- `runtime-dev`: its matching development interfaces.
- `brotli`: source-built Brotli 1.2.1 runtime and development interfaces.
- `zlib`: source-built zlib 1.4 runtime and development interfaces.

LuaRocks is compiled/configured against the OpenResty-bundled LuaJIT 5.1 ABI. Its native rocks use the OpenResty OpenSSL 3.5.10 headers and libraries, not the builder distribution's OpenSSL. The LuaRocks dependency tree is isolated under `/usr/local/apisix/deps`.

The APISIX build consumes the source-built Brotli and zlib provider runtime libraries and matching headers/pkg-config interfaces. Their runtime libraries are staged under `/usr/local/openresty/brotli` and `/usr/local/openresty/zlib`; the Debian builder packages are not used as substitutes for these two compression libraries.

The generic linux/amd64 build uses an x86-64 baseline and does not use `-march=native`.

## Artifact interfaces

- Runtime filesystem: `/opt/forge/artifacts/runtime`.
- Development rockspec, installed-rock inventory, resolver graph, and fetch-time source trace: `/opt/forge/artifacts/development`.
- Build provenance: `/opt/forge/metadata.json`.
- Source lock: `/opt/forge/source.lock` (product and provider inputs; per-rock source identities are captured in the graph and trace, pending external-input pinning and clean replay).
- APISIX, LuaRocks and installed-rock license notices: `/opt/forge/licenses`.

The runtime artifact includes the matching OpenResty runtime, APISIX source/configuration, isolated LuaRocks tree, and an `apisix` launcher. It contains no generated machine credentials. The build smoke test uses a disposable configuration copy and a throwaway Admin API key.

## Scope

Forge builds and validates the gateway application artifacts only. It does not configure a deployed gateway, choose policy, generate System Atlas application configuration, or orchestrate runtime services.


### PCRE compatibility note

OpenResty NGINX uses the separately built PCRE2 10.49 provider. APISIX 3.21.0's pinned LuaRocks dependency graph also includes `jsonschema`, whose rockspec requires `lrexlib-pcre` (the legacy PCRE 8.x API) for plain-LuaJIT CLI schema validation. PCRE1 and PCRE2 are different APIs; the PCRE2 headers cannot satisfy that dependency. The reference build therefore builds a private, source-pinned PCRE 8.45 compatibility library with JIT and Unicode properties, verifies its source archive checksum, and keeps it under the APISIX product prefix. It is not substituted for the OpenResty PCRE2 provider and is not a general-purpose Forge provider. PCRE1 is end-of-life; this isolated compatibility dependency should be removed if the upstream APISIX/jsonschema dependency graph adopts a PCRE2-compatible or pure-Lua CLI path.
