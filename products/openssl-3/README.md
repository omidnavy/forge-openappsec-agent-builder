# OpenResty-compatible OpenSSL 3 3.5.10 provider

This is a OpenSSL 3 provider profile for the APISIX Runtime 1.4.3 / OpenResty 1.31.8.1 build. It is intentionally separate from Forge's HAProxy OpenSSL 4.1.1 provider: matching a dependency name does not make different versions, configure options, or ABI contracts interchangeable.

## Pinned inputs

- OpenSSL 3.5.10, source commit `938b2b47eb2a7c2d12fd0f23aa14b560249883ca`.
- OpenResty's `openssl-3.5.5-sess_set_get_cb_yield.patch`, copied from the OpenResty 1.31.8.1 release source.
- Debian Trixie snapshot `20261209T000000Z`.
- Target: linux/amd64, generic x86-64 baseline.

## Build choices

- Shared OpenSSL libraries for the OpenResty runtime.
- OpenResty session-lookup/yield compatibility patch.
- TLS compression disabled; OpenSSL is not linked to the builder's system zlib.
- KTLS enabled where supported by the kernel and runtime.
- Optimized generic x86-64 code generation; no `-march=native`.
- Upstream OpenSSL test suite is required.

The patch is a compatibility requirement, not an optional optimization. It adds the session-lookup retry behavior used by OpenResty's Lua TLS integration.

## Artifact interface

- Development headers, shared link libraries and `openssl` diagnostic executable under `/opt/forge/artifacts/development/usr/local/openresty/openssl3`.
- Runtime shared libraries, OpenSSL provider modules and configuration under `/opt/forge/artifacts/runtime/usr/local/openresty/openssl3`.
- `/opt/forge/metadata.json` records source, ABI profile, compiler, flags and test status.
- Upstream license under `/opt/forge/licenses/openssl`.

This provider is consumed only by the matching APISIX/OpenResty build profile unless a future consumer proves the same ABI and configuration contract.
