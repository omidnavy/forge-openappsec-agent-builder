# CrowdSec Firewall Bouncer v0.0.38 — host-native artifact

Forge product for the official CrowdSec Firewall Bouncer, pinned to upstream release v0.0.38 and commit 20bd97a219259190229261b601e9f722178ac40d.

This product is built **inside a container** but exported as a host-native filesystem bundle. The host runs the static binary directly under systemd. It is not a runtime container, and Docker or Podman is not required on the Atlas host.

## Source and build profile

| Input | Locked value |
|---|---|
| Upstream | CrowdSec cs-firewall-bouncer v0.0.38 |
| Upstream commit | 20bd97a219259190229261b601e9f722178ac40d |
| Go module baseline | 1.25.2 |
| Forge build toolchain | Go 1.25.14 |
| Builder | Digest-pinned official Go Bookworm image |
| CGO | Disabled |
| Target | linux/amd64, generic x86-64 |
| Linkage | Static executable |
| Artifact | Host-rootfs bundle in tar.gz format |

The build verifies the exact release tag and commit, downloads and verifies the Go module graph, runs the upstream Makefile build and tests, and rejects a binary with a dynamic ELF interpreter or shared-library dependencies. The builder image, toolchain, source tag, commit and build timestamp are recorded in source.lock and metadata.

## Host artifact boundary

The output bundle contains:
- Static executable at /usr/local/bin/crowdsec-firewall-bouncer.
- A Forge-managed systemd unit.
- A reference config with an empty API key (mode 0600 when installed).
- Upstream and collected third-party license notices.
- Source lock, build metadata, build information and the exact upstream source archive.
- Install and uninstall scripts.

The installer preserves existing host configuration and **does not enable or start the service**. A real LAPI URL and a per-host CrowdSec bouncer API key must be entered directly into the root-owned config on the host. The upstream YAML parser does not expand shell-style ${API_URL}/${API_KEY} placeholders, so the shipped config intentionally uses a local LAPI URL and an empty api_key value. No API key, machine credential or deployment secret is generated or embedded during build.

## Atlas firewall ownership model

The reference profile selects nftables for both IPv4 and IPv6 and sets set-only: true. This is deliberate: Atlas owns the host firewall tables, chains, hooks and policy. The bouncer only updates dynamic decision sets; it must not create or own the base firewall rules.

The reference names are:
- IPv4 table: crowdsec; set: crowdsec-blacklists.
- IPv6 table: crowdsec6; set: crowdsec6-blacklists.

The Atlas firewall policy layer must create the corresponding IPv4 and IPv6 nftables tables and install its own input/forward rules referencing the sets. In set-only mode, the bouncer looks up each configured table and creates the timed blacklist set if it is missing; it does not create chains, hooks or packet-filter rules. Do not enable the service until those tables exist and Atlas policy rules reference the exact set names. The configuration is a reference contract and must be reconciled with the final Atlas nftables schema before production rollout.

The service is bounded to CAP_NET_ADMIN, runs without privilege escalation, and logs to the system journal. The nftables backend uses the kernel netlink interface; the host needs nftables support and the required kernel networking facilities.

## Build and validation boundary

The initial reference build validates the source pin, Go module integrity, upstream unit tests, static ELF linkage, default configuration, bundle structure and staging installer. It does **not** yet claim a live host firewall enforcement test or a complete Atlas firewall policy integration. Those require a disposable Linux host/network namespace with nftables capabilities and the final Atlas-owned table/set definitions.

**Build/package proof:** the public-runner build, upstream tests, static-linkage checks, checksum verification, secret checks and DESTDIR installation passed in [run #49168455257](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49168455257). The exported evidence artifact is [16698783899](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49168455257/artifacts/16698783899), retained through December 20, 2026. This is build/package proof only; live nftables packet enforcement remains unvalidated.

## Export and use

BuildKit exports the artifact target to a local directory. The exported dist directory contains the versioned tar.gz and SHA-256 file. Extract it on the target host, review the README and source.lock, then run install.sh as root. Edit `/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml` directly: set `api_url` to the reachable LAPI address and `api_key` to a dedicated bouncer key. Keep the file root-owned and mode 0600. Create the configured IPv4/IPv6 nftables tables and Atlas policy rules before enabling the unit manually; the bouncer creates/reuses the decision sets inside those tables.

The host-native artifact is independent of OCI runtime images. Forge uses a container only as the reproducible build environment; the product itself executes on the host.
