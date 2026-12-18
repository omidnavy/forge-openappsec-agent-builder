# open-appsec NGINX Attachment

This is a separate Forge artifact for the open-appsec NGINX dynamic attachment. It is built against the exact patched NGINX source/build interface exported by **APISIX Runtime 1.4.3**; it is not a replacement NGINX/OpenResty image and it does not include the open-appsec Agent.

## Pinned build inputs

| Input | Pin |
|---|---|
| open-appsec attachment source | `4c88f6389e301fd1958b0448f0e0ce01888a20c5` |
| APISIX Runtime | 1.4.3 |
| OpenResty source | 1.31.8.1, commit `265baf62de60397452f306d61b168ab2c1809d41` |
| APISIX Runtime release | commit `a582dc4dd467732119f35a05a5ee40b406897b98` |
| Patched NGINX core | 1.31.9 |
| Brotli | Forge `brotli-shared` 1.2.1 |
| zlib | Forge `zlib-shared` 1.4 |

The module receives the Runtime's generated NGINX headers, `include_paths.mk`, and `cc_flags.mk`. These are copied into the CMake install prefix at `nginx-src/`, matching the paths expected by the pinned upstream CMake project. OpenSSL and PCRE2 header paths are satisfied by the matching Runtime development interface.

## Artifact layout

The runtime overlay places the module and its private shared-library closure together:

- `/usr/lib/nginx/modules/ngx_cp_attachment_module.so`
- `/usr/lib/libshmem_ipc_2.so`
- `/usr/lib/libosrc_nginx_attachment_util.so`
- `/usr/lib/libosrc_compression_utils.so`
- `/usr/lib/libosrc_shmem_ipc.so`
- Brotli and zlib shared libraries under `/usr/lib`
- `libstdc++.so.6` and `libgcc_s.so.1` under `/usr/lib`

The helper libraries use `$ORIGIN`, and the NGINX module uses `$ORIGIN/../..`, resolving dependencies from the upstream-compatible `/usr/lib` location without a global `LD_LIBRARY_PATH` override. The pinned Debian Trixie builder's `libstdc++` and `libgcc_s` runtime libraries are included and their copyright notices are retained. The compression helper is patched to link explicitly to Forge's zlib provider; it must not depend on accidental symbols exported by the NGINX executable or the builder's system zlib.

## Configuration boundary

The development artifact includes `load-module.conf`, containing the single `load_module` directive to place in the main NGINX configuration context. Forge only builds and packages the attachment. It does not modify APISIX configuration, reload NGINX, change host library directories, or run upstream's invasive installation script.

## Validation scope

The build verifies the pinned runtime source/interface identity, provider versions, shared-library dependencies, and loads the module with the exact APISIX Runtime NGINX binary using `nginx -t`. That proves the module is loadable against the shipped NGINX ABI and configuration hooks.

**The open-appsec Agent is a separate artifact.** This package does not start the Agent, configure its IPC channel, or claim that HTTP inspection is active. Agent/attachment runtime integration must be tested separately after the Agent artifact and its runtime contract exist.
