# CrowdSec Security Engine 1.8.3

Forge product build for the official CrowdSec Security Engine, pinned to upstream tag `v1.8.3` and commit `8a7a177463d6e2a4505eed6e83a624c68319edd7`.

This is the Engine product, separate from `crowdsec-spoa-bouncer`. The Engine provides the local API (LAPI), security event processing, parsers/scenarios, and `cscli` management CLI. The SPOA bouncer consumes decisions from this Engine.

## Build profile

| Input | Value |
|---|---|
| CrowdSec | v1.8.3 |
| Go builder | 1.27.5, pinned image digest |
| Upstream Go baseline | 1.27.3 |
| Target | linux/amd64, generic CPU |
| SQLite | mattn/go-sqlite3, CGO |
| RE2 | 2023-03-01, native C++ static library |
| Linkage | Static executable closure |
| Runtime | scratch |
| Runtime identity | 65532:65532 |

CrowdSec’s upstream Makefile defaults to CGO-backed SQLite and native RE2. Forge preserves those defaults and statically links the final binaries. RE2 is built and tested independently as the reusable `products/re2` provider; CrowdSec consumes its static development interface rather than rebuilding the library. The provider uses the same digest-pinned builder image as CrowdSec so the C++ toolchain assumptions remain aligned. CrowdSec does not reuse HAProxy’s OpenSSL, jemalloc, PCRE2, or Lua providers.

The RE2 provider is published as its own versioned OCI artifact (`localhost/forge/re2:2023-03-01-generic`) with headers, the static archive, pkg-config metadata, provenance metadata and its upstream license. CrowdSec records that provider reference in its own build metadata and carries the RE2 license into its third-party notices.

After consuming RE2, the CrowdSec build verifies the Go module graph, runs CrowdSec’s Go tests in local-only mode, builds `crowdsec`, `cscli`, and upstream notification plugins, and validates that the resulting ELF executables have no dynamic interpreter or `NEEDED` libraries.

## Hub content

`hub-items.lock` carries forward the curated selection from `archive/old-tests/crowdsec/Containerfile`:

- Linux, Linux LPE, HAProxy, Nginx, SSH, HTTP, WordPress, Docker/CRI log parsing and related collections.
- Optional Suricata EVE observation parsing and high/major alert scenarios for Ricata.
- HTTP DoS/cache bypass and CrowdSec AppSec scenarios.
- AppSec default configuration, CRS and virtual-patching collections.
- CDN, crawler, auditd, IPv6 and reverse-DNS postoverflows.

The Hub index itself is pinned separately in `source.lock` and included in the runtime seed. The lock records selected item names; it does not claim that every rule item is automatically installed or that external auxiliary datasets are bundled. Use `cscli hub install` to install the selected items into the writable configuration directory. Keep an eye on upstream item dependencies and licenses when changing this selection.

The invalid archived name `crowdsecurity/cdn-qc-whitelsit` is intentionally omitted.

## Runtime initialization and filesystem contract

The runtime is a static scratch image running as UID/GID `65532:65532`, with no shell, package manager, or dynamic system libraries.

The entrypoint is a small static Go initializer. It:

1. Copies missing default configuration and the pinned Hub index into `/etc/crowdsec`, without overwriting user-provided files.
2. Creates `/var/lib/crowdsec/data`.
3. Generates the local machine credentials at first start with CrowdSec’s own `cscli machines add --auto --force` command.
4. Starts the Engine in the foreground.

No machine credentials, bouncer API keys, SQLite database, or runtime machine identity are embedded in the build artifact. The entrypoint does not automatically enroll with the Central API or register bouncers.

| Purpose | Container path | Persistence |
|---|---|---|
| Configuration, credentials and Hub state | `/etc/crowdsec` | Persistent writable mount recommended |
| SQLite database and runtime data | `/var/lib/crowdsec/data` | Persistent writable volume required |
| Notification plugins | `/usr/local/lib/crowdsec/plugins` | Image-owned, read-only |
| Immutable config seed and Hub index | `/usr/share/crowdsec/defaults/etc/crowdsec` | Image-owned, read-only |
| Temporary files | `/tmp` | Ephemeral writable tmpfs |

The default LAPI listener binds to `0.0.0.0:8080` for access from a private container network. The runtime does not publish ports itself. Prometheus and pprof listeners are disabled by default. Restrict LAPI reachability to trusted agents and bouncers; do not expose it directly to the public Internet.

A deployment using `--read-only` must mount `/etc/crowdsec` and `/var/lib/crowdsec/data` writable. The example runtime test also mounts `/tmp` writable. Existing configuration is preserved on subsequent starts.

The default acquisition file points to `/dev/null` and is a safe placeholder. Mount the actual log sources read-only and add the corresponding `/etc/crowdsec/acquis.d/*.yaml` acquisition definitions. The Engine cannot detect threats from logs it cannot read.

Example:

```sh
docker run -d \\
  --name crowdsec \\
  --read-only \\
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \\
  --mount type=volume,src=crowdsec-config,dst=/etc/crowdsec \\
  --mount type=volume,src=crowdsec-data,dst=/var/lib/crowdsec/data \\
  --cap-drop=ALL \\
  --security-opt=no-new-privileges \\
  ghcr.io/your-org/crowdsec:v1.8.3
```

The example shows the runtime contract; an initial empty `/etc/crowdsec` volume is seeded on first start. Configure acquisition files and install the Hub selection before relying on detection.

## Tests

`tests/lapi-smoke.sh` starts the built runtime with:
- Non-root UID/GID 65532:65532.
- Read-only root filesystem.
- Writable configuration tmpfs and persistent data volume.
- All Linux capabilities dropped and no-new-privileges enabled.
- First-start local machine credential generation.
- LAPI readiness, bouncer registration and a synthetic decision persisted through `cscli`.

The separate HAProxy/SPOA integration workflow will consume this runtime image once the Engine build is validated. The existing bouncer product remains a distinct build and artifact.

## Legacy references

The previous Engine test material remains unchanged under:
- `archive/old-tests/crowdsec/Containerfile`
- `archive/old-tests/crowdsec/compose.yml`
- `archive/old-tests/crowdsec/preload-hub-items.sh`

The legacy recipe’s v1.7.8 build, broad runtime capabilities, host networking, embedded bouncer keys and unpinned dependencies are retained only as historical reference.

## Forge outputs

The artifact target provides:
- Static `crowdsec` and `cscli` executables.
- Upstream notification plugin executables.
- Immutable default config seed, patterns and pinned Hub index.
- A curated Hub selection manifest.
- Go module/build metadata and upstream/third-party license notices.
- A standalone non-root scratch runtime image.

Forge builds, tests and packages these artifacts. Deployment composition and runtime service orchestration remain outside Forge.
