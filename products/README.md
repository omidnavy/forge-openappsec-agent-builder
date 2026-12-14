# Forge product catalogue

This directory contains the reference product definitions maintained by Forge. Each product has its own directory and README describing its upstream source, pinned inputs, build boundary, and validation status.

**Source of truth:** product definitions in this directory are authoritative. The public `forge-openappsec-agent-builder` repository is an isolated execution mirror for selected product builds and tests. The open-appsec Agent's `Containerfile`, `build.sh`, and `source.lock`, plus the CrowdSec host-native bouncer product directories, are mirrored from this repository for public-runner validation. The mirror contains no Forge repository history, System Atlas deployment configuration, or credentials.

| Product | Role | Product documentation |
|---|---|---|
| `apisix` | Apache APISIX gateway application | [README](apisix/README.md) |
| `apisix-runtime` | OpenResty/NGINX runtime used by APISIX | [README](apisix-runtime/README.md) |
| `brotli-shared` | Shared Brotli compression library | [README](brotli-shared/README.md) |
| `crowdsec` | CrowdSec detection engine and local API | [README](crowdsec/README.md) |
| `crowdsec-ebpf-bouncer` | Experimental IPv4 XDP/eBPF fast-path bouncer (host-native bundle) | [README](crowdsec-ebpf-bouncer/README.md) |
| `crowdsec-firewall-bouncer` | Dual-stack nftables bouncer (host-native bundle) | [README](crowdsec-firewall-bouncer/README.md) |
| `crowdsec-openresty-bouncer` | CrowdSec remediation bouncer for OpenResty/NGINX | [README](crowdsec-openresty-bouncer/README.md) |
| `crowdsec-spoa-bouncer` | CrowdSec HAProxy SPOA bouncer | [README](crowdsec-spoa-bouncer/README.md) |
| `haproxy` | HAProxy proxy/load-balancer runtime | [README](haproxy/README.md) |
| `jemalloc` | jemalloc allocator provider | [README](jemalloc/README.md) |
| `lua` | Lua scripting library provider | [README](lua/README.md) |
| `openappsec-agent` | Standalone open-appsec Agent and its Nano services | [README](openappsec-agent/README.md) |
| `openappsec-nginx-attachment` | Separate open-appsec dynamic NGINX attachment module | [README](openappsec-nginx-attachment/README.md) |
| `openssl-3` | OpenSSL 3 provider | [README](openssl-3/README.md) |
| `openssl-4` | OpenSSL 4 provider | [README](openssl-4/README.md) |
| `pcre2-shared` | Shared PCRE2 provider | [README](pcre2-shared/README.md) |
| `pcre2-static` | Static PCRE2 provider | [README](pcre2-static/README.md) |
| `re2` | RE2 regular-expression library provider | [README](re2/README.md) |
| `vinyl-cache` | Sonyl / independent Advanced HTTP Cache for the optional Cache Depot | [README](vinyl-cache/README.md) |
| `zlib-shared` | Shared zlib compression library | [README](zlib-shared/README.md) |

## Cache Depot / Sonyl product boundary

`vinyl-cache` is mirrored from private Forge as **Sonyl**, System Atlas's optional Advanced Cache capability. It is an independent HTTP caching proxy: neither Hapro/HAProxy nor Luna/APISIX is a build or runtime dependency. Either gateway can use native caching without Sonyl, route selected traffic to Sonyl, or be disabled. Gateway-specific integrations are separate optional tracks. The current public workflow proves the standalone build/runtime behavior only.

## open-appsec product boundary

The Agent and NGINX attachment are separate Forge products:

- openappsec-agent builds the orchestration/Nano Agent, HTTP Transaction Handler, Attachment Registration Manager, and Agent Cache.
- openappsec-nginx-attachment builds the NGINX dynamic module against the exact APISIX Runtime NGINX ABI.

The private GHCR package is a **temporary proof fixture** used to test authenticated transfer and cross-product integration. Its OCI images are not the source-of-truth deliverable; the source-controlled Containerfile, build script, source lock, CPU-profile definition, and validation record are.

**Build proof:** public-runner build [#49145416289](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49145416289) passed pinned-source fetch, artifact/provenance checks, exact metadata-to-lock comparison, runtime contract, liblzf.so.1 presence, and standalone startup with the Agent Cache and HTTP Transaction Handler supervisor running. The upstream C++ test suite was not run.

**Private transfer proof:** publisher [#49150213110](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49150213110) rebuilt and published both test images, verified that the package is private and anonymous pulls are denied, and authenticated to pull both images back successfully.

| Proof image | Tag | Published digest |
|---|---|---|
| Build/reference artifact | openappsec-agent-build-0.1.0-linux-amd64-generic | sha256:1836f99557bc89ecaee8ac358b2a3f424454175f79570dfeacec047193c8e3a9 |
| Runtime test image | openappsec-agent-0.1.0-linux-amd64-generic | sha256:458778caf5fc6c256dbc64da2a9d7599a108e27369eda02695593bd4a32cbc1d |

**Corrected-image APISIX integration passed:** [run #49151631906](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49151631906) pulled those corrected Agent tags with APISIX Runtime 1.4.3, APISIX 3.21.0, and NGINX Attachment 0.1.0. It checked the Agent Cache and HTTP Transaction Handler processes, liblzf.so.1, and attachment-specific shared-memory IPC. Diagnostics show the attachment registered to the Agent after six attempts and that the IPC socket was visible in both containers. The local policy loaded; benign traffic reached the backend with HTTP 200; a 4 KB request exceeded the test-only 1 KB limit and received HTTP 403. The diagnostic archive is attached to the run (artifact ID 16691627593). This validates upstream-documented host IPC only; the experimental pairwise-IPC candidate remains unsupported and unvalidated.

**Current reference configuration:** the Agent reference is built and tested as linux/amd64 generic x86-64 (`-march=x86-64 -mtune=generic`). This is the reference baseline only. The future Forge application will generate optimized x86 CPU/microarchitecture-specific variants for supported profiles, with matching dependency builds. Those optimized variants are not built in this reference phase. System Atlas does not target ARM or other non-x86 architectures.

The pinned upstream installer also references optional IPS/Anti-Bot/CSRF resource files absent from the source snapshot; their functionality is not claimed. See [the Agent validation boundary](openappsec-agent/README.md#validation-status).


## CrowdSec host-native bouncers

The Firewall Bouncer and eBPF Bouncer are **host-native products**, not runtime container images. Forge builds each in an isolated container and exports a versioned host-rootfs bundle (`tar.gz`) containing a static executable, systemd unit, secret-free configuration template, installation scripts, source lock, metadata, and license notices. The target host runs the binary directly; Docker/Podman is not required.

- **crowdsec-firewall-bouncer v0.0.38:** baseline dual-stack nftables enforcement. The reference profile uses set-only mode so Atlas retains ownership of firewall tables, chains, hooks, and policy. Atlas must create the IPv4/IPv6 tables and its packet-filter rules; the bouncer creates or reuses the timed decision sets referenced by those rules.
- **crowdsec-ebpf-bouncer:** optional experimental IPv4 XDP fast path, pinned to a source commit because upstream has no release at this revision. The current upstream program does not block IPv6, uses one configured interface, has a 16,777,216-entry BPF map, and detaches its XDP link when the daemon exits. It is not a replacement for the dual-stack nftables bouncer and does not provide an automatic fallback.

The service installers leave both units disabled and stopped. API credentials are deployment-time host secrets, never build inputs. Both products are generic x86-64 references. **Build/package and disposable runtime enforcement tests passed** in [public run #49172815457](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457).

- Firewall Bouncer: the actual exported binary received live IPv4/IPv6 decisions from LAPI, added the bans to the timed sets, dropped banned sources at Atlas-style nftables input rules, allowed clean clients, then removed the decisions and restored connectivity. The tables and packet-filter rules remained Atlas-owned. Runtime diagnostics: [artifact 16700692859](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700692859); host bundle: [artifact 16700866871](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700866871).
- eBPF/XDP Bouncer: the actual exported daemon attached XDP to a disposable veth ingress interface, blocked a live IPv4 ban, left a clean source reachable, restored access after deletion, and detached its process-owned XDP link on shutdown. This does not establish compatibility with every physical NIC or IPv6 blocking. Runtime diagnostics: [artifact 16700935962](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700935962); host bundle: [artifact 16700534009](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700534009).

All four artifacts are retained until December 20, 2026. The runtime labs are disposable Linux tests; target-host/systemd integration, production NIC compatibility, XDP map capacity and IPv6 XDP remain separate engineering gates.
