# CrowdSec HAProxy SPOA Bouncer 0.4.0

Forge product build for the official CrowdSec HAProxy SPOA Bouncer, pinned to upstream tag v0.4.0 and commit 60de9e913d65816d24e37bf6f8d33435a2aeae6c.

This is a separate product from the CrowdSec Security Engine. It is the HAProxy remediation component that receives SPOE messages and consumes decisions from CrowdSec LAPI.

## Build profile

| Input | Value |
|---|---|
| Upstream | cs-haproxy-spoa-bouncer v0.4.0 |
| Go toolchain | 1.27.5 (upstream module baseline: 1.27.1) |
| Target | linux/amd64, generic |
| CGO | Disabled |
| Binary | Static Go executable |
| Runtime | scratch |
| Runtime identity | 65532:65532 |
| Default SPOA transport | Unix-domain socket |
| Default TCP listener | Disabled |
| Default Prometheus listener | Disabled |

The bouncer has its own Go dependency graph. It does not depend on the HAProxy jemalloc/OpenSSL/PCRE2/Lua providers. The image includes the CA trust bundle for TLS connections to LAPI, upstream Lua helpers and HTML templates, the product runtime configuration, and the upstream HAProxy SPOE message configuration.

The build runs the upstream make test suite. Forge separately validates the resulting static ELF and the final non-root runtime image. The runtime YAML uses the upstream `${VAR}` expansion mechanism in the bouncer CLI; no custom shell or config-renderer layer is needed.

## Runtime interface

The bouncer listens by default at:

/run/atlas/ipc/crowdsec-spoa/spoa.sock

The shared socket directory must be mounted writable by the bouncer and traversable by HAProxy. The reference permission model is:

| Item | Owner | Mode |
|---|---|---|
| Shared directory | root:997 | 2770 |
| SPOA socket | 65532:997 | 0660 |
| Bouncer process | 65532:65532 + supplementary GID 997 | non-root |
| HAProxy process | 65532:65532 + supplementary GID 997 | non-root |

The bouncer creates the socket with umask 0117; the setgid directory supplies group 997. Both processes receive supplementary group 997 at runtime. The default configuration leaves LISTEN_TCP empty, so no TCP SPOA listener is opened. TCP can be selected explicitly where required.

Required runtime secret:
- CROWDSEC_KEY: bouncer API key registered with the selected CrowdSec LAPI.

Useful runtime settings:
- CROWDSEC_URL, UPDATE_FREQUENCY, LOG_LEVEL, INSECURE_SKIP_VERIFY.
- LISTEN_UNIX and optional LISTEN_TCP.
- PROMETHEUS_ENABLED, PROMETHEUS_ADDR, PROMETHEUS_PORT.
- APPSEC_URL and CHALLENGE_HTTP_LISTEN for explicitly selected AppSec/challenge use. AppSec remains disabled in this reference runtime profile.

Prometheus and AppSec challenge listeners are disabled by default. Metrics should remain on an internal-only listener when enabled. Do not set INSECURE_SKIP_VERIFY=true in production.

The shipped SPOE snippet is located at /usr/share/forge/examples/haproxy/crowdsec.cfg. It is the Forge-maintained v0.4.0 agent/message definition, based on the upstream syntax and used unchanged by the CI integration test. It is not a generated site configuration. The consuming HAProxy frontend must attach the filter and send the relevant HTTP SPOE group.

## Tests

The dedicated integration test starts a pinned CrowdSec Engine, creates a fresh bouncer key during the test, seeds a synthetic decision for 198.51.100.10, and starts the bouncer and HAProxy on an isolated Docker network. It verifies:
- SPOA socket creation with UID 65532, GID 997, mode 0660.
- HAProxy can connect to the Unix socket without added capabilities.
- The source address with an active CrowdSec decision receives HTTP 403.
- A clean source address receives HTTP 200.
- Both runtime images use UID 65532:65532 and a read-only root filesystem.

The test API key is generated at runtime and never stored in the repository or image. It uses reserved documentation addresses only inside the isolated CI bridge network.

Optional CrowdSec AppSec, CAPTCHA challenge delivery, GeoIP headers, Prometheus scraping, and multi-host configuration are upstream product features, but are not claimed as validated by this initial decision-enforcement test. The upstream SPOA request-body inspection path is bounded by the SPOE frame size (approximately 50 KB); larger requests use the no-body message and therefore do not receive body-dependent inspection.

## Legacy test references

The previous user test material remains unchanged under:
- archive/old-tests/crowdsec-spoa-bouncer/ (v0.3.0 image recipe and source archive).
- archive/old-tests/crowdsec/ (older CrowdSec Engine configuration and test stack).
- archive/old-tests/haproxy/ (older HAProxy deployment configuration).

The old v0.3.0 artifacts are retained for historical comparison. The Forge build uses upstream v0.4.0 instead and does not copy legacy static keys, privileged container flags, host-network assumptions, or the older CrowdSec Engine configuration into the new product.

## Forge outputs

The artifact target provides:
- Static bouncer binary and runtime filesystem assets.
- Default runtime configuration with environment-supplied secrets.
- Upstream HAProxy SPOE configuration example.
- Upstream and collected third-party license notices.
- Go module dependency listing, binary build information, and machine-readable build metadata.

The runtime target is an independently runnable, non-root scratch image. Forge builds and tests this product artifact; selecting or composing it with a deployed HAProxy/CrowdSec topology remains outside Forge's build responsibilities.
