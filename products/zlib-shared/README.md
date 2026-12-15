# zlib 1.4 shared provider

Source-built shared zlib for APISIX Lua FFI dependencies and the future open-appsec NGINX attachment reference product.

- Upstream: https://github.com/madler/zlib
- Tag: `v1.4`
- Commit: `99623ef7097352da7993ba614161fd6a311e046e`
- Source archive: `https://www.zlib.net/zlib-1.4.tar.gz`
- Checksum-verified fallback mirror: `https://fossies.org/linux/misc/zlib-1.4.tar.gz`.
- SHA-256: `02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584`
- Linkage: shared provider, SONAME `libz.so.1`.
- Build target: linux/amd64 generic x86-64 baseline, no `-march=native`.
- Tests: upstream `make test` plus runtime SONAME/version checks.

The official archive URL is attempted first. The fallback is used only when the downloaded bytes fail the same upstream-published SHA-256 check; mismatched responses are discarded, and the pinned digest is never relaxed.

The matching APISIX Runtime compiles the same pinned zlib 1.4 source statically into NGINX using the same CPU baseline. This provider exposes the shared interface for Lua FFI/native consumers. The 1.4 release includes the upstream CVE-2026-85091 fix.
