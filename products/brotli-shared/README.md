# Brotli 1.2.1 shared provider

Source-built shared encoder, decoder and common libraries for APISIX/OpenResty consumers and the future open-appsec NGINX attachment reference product.

- Upstream: https://github.com/google/brotli
- Tag: `v1.2.1`
- Commit: `db24a98aed38a16de78cc05ca15cdd8dc2a0d92d`
- Linkage: shared only; no static archive in the runtime interface.
- Build target: linux/amd64 generic x86-64 baseline; Forge supplies the declared `-march=x86-64` compiler target flag, never `-march=native`.
- Tests: upstream CMake/CTest suite.

The runtime interface is installed under `/usr/local/openresty/brotli`; headers, pkg-config files and the CLI are kept in the development interface. The 1.2.1 source pin includes the upstream fix for CVE-2026-111497.
