# Vinyl Cache 9.1.1 — Sonyl / Cache Depot

**Atlas identity:** Sonyl, the Advanced Cache capability in the optional Cache Depot.

**Upstream product:** Vinyl Cache, the successor name used by the Varnish Cache project.

This product is an independent HTTP caching reverse proxy. It is not an HAProxy module, an APISIX module, or a required dependency of either gateway. Hapro and Luna can operate with their own native caching features when Sonyl is disabled. When enabled, either gateway may route selected traffic to Sonyl; both may use it, or neither may. Those gateway integrations are separate optional deployment contracts and do not participate in this product's build.

## Pinned upstream

- Release: 9.1.1, published December 10, 2026.
- Source archive: https://vinyl-cache.org/downloads/vinyl-cache-9.1.1.tgz
- SHA-256: 697cf80e93d7bd107f43bb3e9ed2f17e0eb56e6eaa3f4ac4b4c51eefea008160
- Source repository: https://code.vinyl-cache.org/vinyl-cache/vinyl-cache
- License: BSD-2-Clause.
- Official release record: https://vinyl-cache.org/releases/rel9.1.1.html

The upstream project moved its source hosting from GitHub to its own Forgejo service. Forge pins the published release archive and verifies the published SHA-256 before extraction; it does not depend on a moving branch or a GitHub mirror.

## Build profile

The reference build targets linux/amd64 with a generic x86-64 baseline. It uses the digest-pinned Debian Trixie image and timestamped Debian package snapshot recorded in source.lock.

The build uses the upstream-supported source process:

    sh autogen.sh
    ./configure --prefix=/usr --sysconfdir=/etc --localstatedir=/var \
      --with-statedir=/var/lib/vinyl-cache --with-jemalloc
    make
    make check
    make install DESTDIR=/opt/forge/stage

The required build libraries and tools are resolved from the pinned Debian snapshot. No Hapro or Luna build context is required.

Build the runnable reference image from the repository root:

    podman build \
      --platform linux/amd64 \
      --tag localhost/forge/vinyl-cache:9.1.1-generic \
      --file products/vinyl-cache/Containerfile \
      products/vinyl-cache/

Build the source-built artifact-provider stage with:

    podman build \
      --platform linux/amd64 \
      --target artifact \
      --tag localhost/forge/vinyl-cache-artifact:9.1.1-generic \
      --file products/vinyl-cache/Containerfile \
      products/vinyl-cache/

## Runtime contract

Vinyl Cache translates VCL into C, compiles that C into a loadable shared object, and loads it. That is part of the normal runtime configuration lifecycle, not just a build-time step. Consequently, the runtime image intentionally includes GCC, binutils, libc development headers, and the runtime libraries required by the generated VCL module. A scratch or distroless runtime without a compatible compiler toolchain would not satisfy this contract.

The reference container runs as UID/GID 65532 without Linux capabilities and uses the explicit unprivileged jail mode, -j none. This avoids granting the container root privileges merely to activate the upstream privilege-separation jail. It also means the VCL and any VMODs loaded by this process must be trusted deployment inputs; this profile does not claim an additional Vinyl Cache jail boundary.

| Property | Reference contract |
|---|---|
| Process user | 65532:65532 |
| HTTP listener | :8080 by default; configurable with LISTEN_ADDRESS |
| VCL file | /etc/vinyl-cache/default.vcl; configurable with VCL_FILE |
| Work directory | /var/lib/vinyl-cache; configurable with VINYL_WORKDIR |
| Cache storage | malloc,256M by default; configurable with CACHE_SIZE |
| CLI | 127.0.0.1:6082, loopback only |
| CLI secret | Generated at runtime under /run/vinyl-cache/secret unless supplied via VINYL_CLI_SECRET_FILE |
| VCL compiler | GCC and binutils available at runtime |
| Persistent cache | Not promised; the default malloc store is volatile |

The shipped VCL is a conservative generic example pointing at a local demonstration origin on 127.0.0.1:18081. Replace or mount the VCL for the deployment's actual origin and policy before routing production traffic. The example passes requests containing Authorization or Cookie headers and never caches responses that set a cookie. Built-in VCL continues to apply origin Cache-Control semantics such as private and no-store.

### Linux work directory requirements

Vinyl Cache uses mapped files for shared memory, and its VCL compiler writes and loads shared objects in its work directory. On Linux, upstream recommends a tmpfs work directory for performance. **The work directory must be mounted executable; do not mount it with noexec.** Raise the container memlock ulimit sufficiently for the shared-memory mappings.

An illustrative container launch profile is:

    podman run --read-only \
      --tmpfs /var/lib/vinyl-cache:rw,nosuid,nodev,exec,size=512m,uid=65532,gid=65532,mode=0700 \
      --tmpfs /run/vinyl-cache:rw,nosuid,nodev,noexec,size=16m,uid=65532,gid=65532,mode=0700 \
      --ulimit memlock=-1:-1 \
      -p 127.0.0.1:8080:8080 \
      localhost/forge/vinyl-cache:9.1.1-generic

The tmpfs sizes, cache size, listener exposure, memory limits, VCL, and backend policy are deployment choices—not production sizing recommendations. Keep the listener private behind the selected Atlas gateway or other trusted upstream. Do not expose the administrative CLI outside the container.

## Optional integrations

- **Hapro:** can route selected HTTP traffic to Sonyl. It may also use its own native cache without Sonyl.
- **Luna / APISIX:** can route selected HTTP traffic to Sonyl. It may also use its own native cache without Sonyl.
- **Both gateways:** may share one Sonyl instance or use separate Sonyl instances. If a single instance serves multiple applications or tenants, the VCL must deliberately partition cache keys and invalidation authority to prevent cross-tenant content exposure.

No gateway is a build-time or startup dependency of Sonyl. Gateway-specific route/configuration adapters and end-to-end integrations remain separate work and must be validated independently.

## Artifact interfaces

- Runtime filesystem: /opt/forge/artifacts/runtime
- Source lock and build/runtime metadata: /opt/forge/source.lock and /opt/forge/metadata.json
- License notice: /opt/forge/licenses/vinyl-cache/LICENSE

## Validation evidence

**Status: standalone reference build and runtime validation passed on December 14, 2026.** The public execution mirror completed [GitHub Actions run #49305314772](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49305314772) successfully against the matching Sonyl product definition.

The completed run verified:

- Pinned Vinyl Cache 9.1.1 archive download and SHA-256 verification.
- Generic linux/amd64 build using the digest-pinned Debian Trixie base and timestamped package snapshot.
- Upstream `make check`.
- Runtime dynamic-link inspection with no unresolved `not found` libraries.
- Runtime VCL compilation and startup through the shipped example configuration.
- Anonymous repeated GET served as a cache hit.
- Authorization-bearing GET bypassed the shared cache.
- The anonymous cached object remained intact after the authenticated bypass.
- Hardened container execution as UID/GID 65532, with a read-only root filesystem, all Linux capabilities dropped, no-new-privileges, and writable executable workdir tmpfs.

The run also confirms the runtime image can perform the normal VCL-to-shared-object compilation lifecycle; the compiler toolchain remains intentionally present at runtime.

**Validation boundary:** this is a standalone generic linux/amd64 product proof. It does not validate Hapro/Luna routing adapters, shared-tenant cache-key partitioning, production workload sizing, or deployment-specific VCL. The runtime image was built and exercised by CI; no OCI image is published or claimed as the Forge deliverable. The diagnostic artifact from this run is temporary and expires December 21, 2026.
