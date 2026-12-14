# Vinyl Cache 9.1.1 — Sonyl / Cache Depot

System Atlas identity: Sonyl, the Advanced Cache capability in the optional Cache Depot.

Upstream product: Vinyl Cache, the successor name used by the Varnish Cache project.

This product is an independent HTTP caching reverse proxy. It is not an HAProxy module, an APISIX module, or a required dependency of either gateway. Hapro and Luna can operate with their own native caching features when Sonyl is disabled. When enabled, either gateway may route selected traffic to Sonyl; both may use it, or neither may. Those gateway integrations are separate optional deployment contracts and do not participate in this product's build.

## Pinned upstream

- Release: 9.1.1, published December 10, 2026.
- Source archive: https://vinyl-cache.org/downloads/vinyl-cache-9.1.1.tgz
- SHA-256: 697cf80e93d7bd107f43bb3e9ed2f17e0eb56e6eaa3f4ac4b4c51eefea008160
- Source repository: https://code.vinyl-cache.org/vinyl-cache/vinyl-cache
- License: BSD-2-Clause.
- Official release record: https://vinyl-cache.org/releases/rel9.1.1.html

## Build profile

Generic linux/amd64 x86-64 reference. Digest-pinned Debian Trixie base and timestamped package snapshot. The build downloads and verifies the upstream archive, builds from source, runs upstream make check, stages the runtime installation and executes an independent cache-behavior smoke test.

The runtime intentionally includes the C compiler and linker needed to compile VCL into loadable shared objects. Sonyl runs as UID/GID 65532 with the explicit unprivileged mode -j none; VCL and VMOD inputs must therefore be trusted. The VCL workdir must be writable and executable (not mounted noexec); a tmpfs workdir and sufficient memlock ulimit are recommended. The administrative CLI is bound to loopback and protected by a runtime-generated secret.

No gateway is a build or startup dependency. Hapro and Luna integrations are independent optional contracts. Shared multi-tenant use requires explicit VCL cache-key and invalidation partitioning.

Execution validation is recorded by the public execution mirror workflow; no gateway integration or production sizing is included in that proof.
