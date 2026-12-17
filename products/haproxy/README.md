# System Atlas — Hapro / HAProxy 3.4.9

HAProxy is the **Commander — Hapro** of the **Edge Command Center (ECC)**. This product runtime is the manually authored reference that a future Forge application should generate from declarative build, tuning, and integration contracts.

## Atlas role

Hapro performs edge protocol termination, HTTP/TCP/UDP routing, L4/L7 proxying, rate limiting, connection management, request normalization, and first-stage enforcement. In the canonical request path, Edge Command Center follows Orbital Shield and precedes optional Cache Depot and API Control Center.

The image must remain independently runnable. It does not require CrowdSec, Vinyl, APISIX, Mission Control Center, or any other optional Atlas component to start.

## Build inputs

| Component | Selected build |
|---|---|
| HAProxy | 3.4.9 |
| jemalloc | 5.4.0 shared allocator |
| OpenSSL | 4.1.1 shared TLS libraries |
| PCRE2 | 10.49, static 8-bit, JIT enabled |
| Lua | 5.5.1, static |
| VTest2 | pinned commit from `vtest2.lock`, test-only harness |
| Runtime | digest-pinned Distroless CC Debian 13 |

Build target: `linux/amd64`, generic CPU baseline, glibc. OpenSSL and jemalloc are dynamic runtime dependencies; PCRE2 and Lua are statically linked. Provider versions are product-specific; they are not a universal dependency policy for other Atlas products.

## Feature profile

The reference build enables threads, OpenSSL, ECH, native OpenSSL QUIC, kTLS, TCP Fast Open, namespaces, Linux capability code, transparent-proxy code, getaddrinfo, shared memory, Prometheus metrics, static PCRE2/JIT, and static Lua.

Compile-time feature availability does not grant runtime capabilities. The default container requires no added Linux capabilities. Transparent proxying and privileged port binding require separate deployment-profile reviews.

## Runtime identity and hardening

| Property | Value |
|---|---|
| Runtime user/group | `65532:65532` |
| Root filesystem | Read-only compatible |
| Default capabilities | Drop all |
| No-new-privileges | Required |
| Stop signal | `SIGUSR1` |
| Health listener | TCP `:8080` |
| Master CLI | `/run/atlas/haproxy/master.sock` |
| Master CLI socket | UID 65532, GID 990, mode 0660, admin level |
| Runtime writable path | tmpfs at `/run/atlas/haproxy` |

The container runtime must mount `/run/atlas/haproxy` as a writable tmpfs when using a read-only root filesystem, and add GID 990 to the HAProxy process so it can create the socket with the designated group ownership. For the reference control socket, use owner UID 65532, group GID 990, mode 2770. Only the Atlas management component should also receive GID 990 and a read-only mount of this socket directory. Never publish the master CLI over TCP.

Example Podman/Docker runtime options:

```sh
--read-only \\
--tmpfs /tmp:rw,nosuid,nodev,size=16m \\
--tmpfs /run/atlas/haproxy:rw,nosuid,nodev,noexec,size=8m,uid=65532,gid=990,mode=2770 \\
--group-add 990 \\
--cap-drop=ALL \\
--security-opt=no-new-privileges
```

The image also prepares the default runtime directory as UID 65532:GID 990 with mode 2770 for deployments that intentionally use a writable root filesystem. A read-only root filesystem still needs the explicit tmpfs mount shown above.

## Filesystem contract

The image provides the following empty mount points:

| Purpose | Container path |
|---|---|
| Main configuration | `/etc/haproxy/haproxy.cfg` |
| Config fragments | `/etc/haproxy/conf.d/` |
| ACLs and maps | `/etc/haproxy/data/acl/` |
| Lua scripts | `/etc/haproxy/data/lua/` |
| Error pages | `/etc/haproxy/data/http/` |
| Static response pages | `/etc/haproxy/data/static/` |
| Subnet / GeoIP maps | `/etc/haproxy/data/subnets/` |
| Certificates and keys | `/etc/haproxy/data/certs/` |
| DH parameters | `/etc/haproxy/data/dhparams/` |
| Optional server state | `/var/lib/haproxy/` |
| Ephemeral runtime | `/run/atlas/haproxy/` |
| Hedge SPOA IPC (optional) | `/run/atlas/ipc/crowdsec-spoa/` |

Configuration, policy maps, Lua, static content, certificates and DH parameters are deployment-owned read-only mounts. Certificate private keys and credentials are secret inputs; they are never baked into the image. Persistent server-state is optional and receives a dedicated state mount only when the selected profile enables it.

The old test layout maps to these paths as described in [the Atlas HAProxy runtime contract](../../docs/phase-a/atlas-haproxy-runtime-contract.md). Absolute paths inside old configuration fragments must be updated during migration.

## Optional capability: geographic access policy

Country allow/deny is a standalone Edge Command Center capability. It does **not** require CrowdSec, Mission Control Center, Hedge, APISIX, or the Cache Depot. The Composer can enable it for a deployment that uses HAProxy alone.

The capability manifest is `capabilities/geo-ip-access-policy.v1.json`. It describes two modes:

- **Deny selected countries:** deny a request when its source address matches the merged IPv4 or IPv6 CIDR ranges for a selected country.
- **Allow selected countries:** deny a request unless its source address matches the merged ranges for one of the selected countries.

The generated configuration uses HAProxy's native `src -f` ACL criterion. HAProxy supports source-address matching from IPv4 and IPv6 pattern files; it evaluates the source address visible to HAProxy. [HAProxy 3.4 configuration manual](https://docs.haproxy.org/3.4/configuration.html).

The Composer/Distributor should resolve country selection to two generated policy files—one IPv4 and one IPv6—and a config fragment at `/etc/haproxy/conf.d/atlas-geographic-access.cfg`. Those files are deployment inputs under `/etc/haproxy/data/subnets/atlas/`; they are not baked into this generic image. The selected dataset must include provider, source/product, dataset version, retrieval time, license/terms and SHA-256 metadata. A missing selected country dataset must fail composition rather than silently weaken the policy.

**Source-address trust matters.** HAProxy's `src` criterion sees the TCP peer address. Do not base country enforcement on an arbitrary client-supplied `X-Forwarded-For` or `Forwarded` header. When a trusted upstream proxy supplies the original client address using PROXY protocol, the Composer must explicitly configure `accept-proxy` only on a listener reachable exclusively from that trusted upstream. Never enable it on a public listener that accepts untrusted peers.

The old archive contains 250 IPv4 and 250 IPv6 country files, plus separate custom IP deny lists. Those files are useful migration/reference data, but the archived files have no verified source/version/license/retrieval metadata, and the old saved frontend does not reference them. They are **not** treated as a production-ready dataset or copied into the runtime image. The CI test uses synthetic loopback CIDRs only to test HAProxy's ACL behavior; they do not represent any country.

CrowdSec decisions and AppSec are separate optional capabilities. If enabled, Hedge/SPOE can add dynamic reputation decisions and Secura can add request inspection; neither is a prerequisite for the local geographic ACL capability.

## Atlas IPC decisions

### Hedge / CrowdSec SPOA

CrowdSec's current HAProxy SPOA bouncer supports a Unix-domain listener. The reference socket path is `/run/atlas/ipc/crowdsec-spoa/spoa.sock`, under a shared directory using reference GID 997 and mode 2770. HAProxy joins supplementary GID 997 only when edge decision enforcement is enabled.

The bouncer itself is not included in this image. Its selected version, socket ownership/mode, SPOE messages, and AppSec behavior still need a real end-to-end integration test. The current CI test exercises the HAProxy Unix-socket upstream transport with a local mock HTTP service; it is not presented as a CrowdSec protocol test.

### Luna / APISIX

The standard APISIX gateway listener is configured through TCP `node_listen` ports. APISIX also uses Unix sockets internally for other components, but those are not its normal gateway listener. Hapro therefore connects to Luna through a private container-network TCP endpoint in the initial contract; it must not be exposed publicly merely to connect two Atlas components.

### Sonyl / Vinyl Cache

No socket path is hard-coded yet. The cache's actual listener capabilities must be validated before choosing UDS or TCP as its stable interface.

## Runtime base and dependency closure

The final runtime is based on the digest-pinned image in `runtime-base.lock`:

`gcr.io/distroless/cc-debian13@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd`

The runtime contains the custom provider libraries `libjemalloc.so.2`, `libssl.so.4`, and `libcrypto.so.4`, plus the reviewed system closure. PCRE2 and Lua remain statically linked. The runtime base supplies glibc, the dynamic loader, GCC support libraries, C++ runtime, and CA trust bundle; `libcrypt.so.1` is copied explicitly from the pinned Debian build environment.

The builder exports detached debug symbols separately. Only stripped runtime ELF files are copied into the final image.

## Regression and runtime validation

The test-only VTest2 stage builds the pinned harness from `vtest2.lock` and runs the selected upstream HAProxy VTC categories: `default`, `bug`, `devel`, and `slow`. The harness and test dependencies are excluded from the runtime image.

CI currently verifies:

- Provider interfaces and HAProxy ELF dependency closure.
- HAProxy version/features and stripped runtime ELF with detached debug symbols.
- Full selected upstream VTest2 regression suite.
- Runtime configuration validation.
- Non-root, read-only root filesystem, no added capabilities, and `no-new-privileges`.
- Health HTTP response and clean `SIGUSR1` shutdown.
- Docker embedded DNS and outbound TLS chain/hostname validation against a local test CA.
- HAProxy master CLI socket creation/permissions.
- HAProxy HTTP backend connection over a Unix-domain socket with separate group-based access.

The Unix-socket smoke test proves the HAProxy transport and filesystem permission model. It does not prove the CrowdSec SPOE protocol, AppSec request inspection, real APISIX routing, Vinyl integration, or a full Atlas request path.

## Build and distribution

The workflow builds the providers first and exports their development/runtime interfaces as four named BuildKit contexts: `jemalloc`, `openssl`, `pcre2`, and `lua`. Forge then generates a separate generic HAProxy build context with `forge generate` and builds both the artifact and runtime targets through `forge image`. The source-controlled Containerfile remains the reviewed reference; generation never rewrites it. The workflow retains its existing runtime checks and uploads the complete Forge bundle plus independent image downloads for HAProxy runtime, HAProxy build artifacts, and each provider.

See `products/haproxy/runtime/atlas-runtime-contract.v1.json` for the machine-readable runtime contract.
