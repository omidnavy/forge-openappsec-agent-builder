# APISIX Runtime 1.4.3 — source-built OpenResty

This product builds the APISIX-specific OpenResty runtime from pinned source. It is not the APISIX gateway application itself, and it does not use Bitnami or an upstream runtime image.

The compatibility target is Apache APISIX 3.21.0, whose `.requirements` pins APISIX Runtime 1.4.3. That runtime uses OpenResty 1.31.8.1 and applies the APISIX NGINX module's pinned patch set to bring the NGINX core to 1.31.9.

## Dependency decisions

| Component | Pin | Build boundary |
|---|---|---|
| OpenSSL | 3.5.10 | Independent OpenResty-compatible shared provider |
| PCRE2 | 10.49 | Independent OpenResty-compatible shared provider, JIT enabled |
| LuaJIT | 2.1-20261023 | Built from the exact OpenResty source bundle |
| zlib | 1.4 | Independently pinned upstream source, statically built into NGINX with explicit zlib build flags |
| NGINX/OpenResty | 1.31.8.1 source, NGINX core patched to 1.31.9 | Integrated runtime product |
| Wasmtime C API | 0.38.1 | Built from source with its pinned Cargo.lock |
| APISIX NGINX modules | Pinned commits in source.lock | Built into this exact NGINX runtime |

LuaJIT stays integrated with the OpenResty source build because its internals and patches are tightly coupled to that release. zlib is fetched as its own digest-pinned upstream source input and compiled by NGINX's supported `--with-zlib` path with explicit optimization and hardening flags; NGINX statically links the result. OpenSSL and PCRE2 have independent provider artifacts because their ABI and build contracts are explicit and useful to validate separately.

The OpenSSL 3 provider applies OpenResty's session-lookup/yield patch. PCRE2 is a shared 8-bit build with Unicode and JIT. NGINX links to those exact providers through explicit include/library paths and embedded runtime search paths. zlib is statically linked from the separately verified 1.4 source archive, avoiding a host zlib dependency.

## Architecture profile

The first reference target is linux/amd64 with a generic x86-64 baseline. The build does not use `-march=native`. Architecture-specific profiles such as x86-64-v3 and armv8-a should be added as distinct provider identities after the generic build and tests are proven.

## Build inputs

All source commits, source archive digests, module versions, configure flags, dependency provider references and the APISIX consumer version are recorded in `source.lock`.

The build recipe pins the APISIX Runtime 1.4.3 module set rather than cloning moving branches or relying on the latest module tags. The NGINX 1.31.9 patch is applied by the pinned `apisix-nginx-module` source.

## Artifact interfaces

- Runtime root filesystem under `/opt/forge/artifacts/runtime`.
- Development headers and the captured `nginx -V` output under `/opt/forge/artifacts/development`.
- Exact OpenSSL and PCRE2 provider metadata under `/opt/forge/provider-metadata`.
- Build provenance under `/opt/forge/metadata.json`.
- Upstream and third-party license notices under `/opt/forge/licenses`.

The captured `nginx -V` output is an input contract for the later open-appsec attachment product. The attachment will be compiled separately against this runtime's NGINX version and configure flags.

## Scope

Forge builds, tests and packages these runtime artifacts. It does not configure APISIX deployments, choose runtime policies, orchestrate services, or generate System Atlas application configuration.

## NGINX dynamic-module development interface

The development artifact exports the exact patched NGINX source/build interface under `usr/share/forge/apisix-runtime/nginx-src`: the NGINX source tree, generated `objs` headers, `include_paths.mk` derived from the exact NGINX `objs/Makefile`, and `cc_flags.mk` containing the exact OpenResty `--with-cc-opt` value. Compiled object files are excluded. External OpenResty bundle include directories, APISIX module include directories, and the zlib source include directory are vendored under relocatable paths. The export validation rejects any temporary `/tmp` path remaining in the include manifest. A native-module builder copies this interface to `/usr/local/openresty/nginx-src`. It uses the separately pinned `openssl-3`, `pcre2-shared`, and `zlib-shared` provider development headers at their recorded absolute paths.
