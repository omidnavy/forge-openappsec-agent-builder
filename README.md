# Forge open-appsec Agent builder

This public repository is a minimal, isolated execution mirror for building and testing selected Forge product definitions. Its open-appsec Agent inputs mirror products/openappsec-agent/; the Vinyl Cache / Sonyl product mirrors products/vinyl-cache/; the Rathole reverse-tunnel product mirrors products/rathole/; the two CrowdSec host-native bouncer directories mirror products/crowdsec-firewall-bouncer/ and products/crowdsec-ebpf-bouncer/ from private Forge, which remains the source of truth.

**This repository is not the product source of truth and its OCI images are not the project deliverable.** The durable reference deliverables are the Forge Containerfile, build script, source lock, dependency/runtime contract, CPU-profile definition, and validation documentation. The public mirror exists to run disposable proof builds and downstream integration checks on free public GitHub-hosted runners.

## Rathole reverse-tunnel validation

The `products/rathole/` directory and the `.github/workflows/rathole.yml` workflow mirror the private Forge source definition. Rathole is a single binary with separate server and client runtime roles; this workflow builds both roles and tests authenticated Noise KK TCP and UDP forwarding. It uses no gateway, WAF, cache, or firewall dependency.

**Validation status: pending.** This public mirror is only the execution harness. The private Forge repository remains the source of truth, and the workflow does not publish an OCI image or treat it as the deliverable.

## Product input and build

The mirror's `Containerfile`, `build.sh`, and `source.lock` are kept byte-for-byte identical to the Forge product directory. The pinned source commit, Debian package snapshot, builder/runtime base image digest, yq release, and checksums are recorded in `source.lock`.

The product is the standalone open-appsec Agent and Nano services. It is separate from the NGINX attachment and APISIX Runtime products. This APISIX integration profile sets `registered_server=APISIX`; generic NGINX deployments require a separate registration target.

The current Agent reference supports **linux/amd64 generic x86-64 only** with `-march=x86-64 -mtune=generic`. The build script rejects other `CPU_TARGET` values. x86-64-v2/v3/v4, named microarchitecture tuning, arm64/other architectures, and target-matched dependency builds are not implemented or validated here.

## Proof build and registry transfer

Build [#49145416289](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49145416289) passed source fetch, artifact/provenance checks, exact generated-metadata-to-lock comparison, runtime contract, `liblzf.so.1` verification, and standalone startup with the Agent Cache and HTTP Transaction Handler supervisor running.

Publisher [#49150213110](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49150213110) rebuilt both OCI proof images and published them to the dedicated private GHCR package `ghcr.io/omidnavy/forge-openappsec-agent`. It verified private visibility, anonymous-pull denial, and authenticated pull-back.

| Proof image | Tag | Registry digest |
|---|---|---|
| Build/reference artifact | `openappsec-agent-build-0.1.0-linux-amd64-generic` | `sha256:1836f99557bc89ecaee8ac358b2a3f424454175f79570dfeacec047193c8e3a9` |
| Runtime test image | `openappsec-agent-0.1.0-linux-amd64-generic` | `sha256:458778caf5fc6c256dbc64da2a9d7599a108e27369eda02695593bd4a32cbc1d` |

These are disposable test references, not the lasting reference deliverable.

## Corrected APISIX integration proof

Manual integration [#49151631906](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49151631906) passed against the corrected Agent images plus APISIX Runtime 1.4.3, APISIX 3.21.0, and NGINX Attachment 0.1.0.

It verified Agent Cache and HTTP Transaction Handler processes, `liblzf.so.1`, attachment-specific shared-memory socket readiness, registration of the attachment to the Nano service, and visibility of the shared IPC objects in both Agent and gateway namespaces. The local policy loaded; a benign request reached the disposable backend with HTTP 200; the 4 KB test request exceeded the 1 KB test limit and received HTTP 403. The Handler debug log records the 4096/1024 body-size-limit event. The diagnostics archive is attached to the run (artifact ID 16691627593).

This is proof of the upstream-documented host-IPC path only. The experimental private pairwise-IPC candidate remains unsupported and unvalidated.

## Forge-built CrowdSec to HAProxy integration proof

The public-runner integration [#49163468463](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49163468463) passed using the exact, digest-pinned Forge runtime images already published to the private `ghcr.io/omidnavy/forge` package. The integration workflow authenticates to GHCR, pulls and verifies the images, and tests them; it does not rebuild or republish any product.

| Forge product | Version | Immutable image digest |
|---|---:|---|
| CrowdSec Engine runtime | 1.8.3 | `sha256:36ade1a7f1f16f3ba1b4e881a6a9bc17f2b2bda7d84474fb777a5e309bdbeb1a` |
| CrowdSec HAProxy SPOA Bouncer runtime | 0.4.0 | `sha256:b722867ab96901367ee74fe18a81e191f21f6031218cc2f77ba5110a82ed31f8` |
| HAProxy runtime | 3.4.9 | `sha256:00e4d86999bcc0f4409e0226b98485fb1685895d7953cd57c6ae892d016b6f90` |

The successful test verified all three images' product/version/architecture metadata, started the Forge-built Engine and LAPI, registered a fresh test-only bouncer key, inserted a synthetic ban, started the Forge-built SPOA bouncer and HAProxy, and exercised actual traffic:

- The banned test source received HTTP 403.
- The clean test source reached the test backend and received HTTP 200.
- The SPOA Unix socket was owned by `65532:997` with mode `0660`.
- All three product containers ran as non-root with read-only root filesystems.

Diagnostics are attached to the successful run as artifact [16696986540](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49163468463/artifacts/16696986540) (retained until 2026-12-20). This is an integration proof for these exact Forge image digests, not a deployment bundle or a new source-of-truth product definition.

## Validation boundaries

- The upstream C++ test suite has not been run.
- The pinned upstream installer still attempts to copy IPS/Anti-Bot/CSRF resource files absent from the pinned source snapshot; these auxiliary features are not claimed.
- The successful build and integration cover generic x86-64 only.
- The build/publisher workflow verifies the reference definition and test image; it does not complete the wider Forge product corpus or implement the Forge application.


## CrowdSec host-native artifact builds

This mirror also executes the private Forge definitions for:
- [CrowdSec Firewall Bouncer](products/crowdsec-firewall-bouncer/README.md): v0.0.38, a dual-stack nftables host-native bundle. The reference profile is set-only; Atlas owns the firewall policy and must pre-create the IPv4/IPv6 decision sets.
- [CrowdSec eBPF/XDP Bouncer](products/crowdsec-ebpf-bouncer/README.md): pinned experimental IPv4-only fast path. It does not replace the dual-stack nftables bouncer and does not provide automatic fallback.

The dedicated [host-artifact workflow](.github/workflows/crowdsec-host-artifacts.yml) builds each product in a container and exports its tar.gz host bundle. The host runs the binary directly under systemd; the exported product is not a runtime OCI image. The workflow verifies checksums, static linkage, secret-free runtime configuration, and a staging install. Both products passed this build/package validation in [run #49168455257](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49168455257): [Firewall artifact](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49168455257/artifacts/16698783899) and [eBPF artifact](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49168455257/artifacts/16698649290). It does not claim live nftables enforcement or XDP packet-drop validation.


### Live host-native enforcement tests

The host-artifact workflow now follows the build/package gate with two disposable runtime labs:
- The Firewall Bouncer test starts the actual exported binary in an isolated Linux network namespace, provisions Atlas-style IPv4/IPv6 tables and input rules, then verifies LAPI ban propagation, packet drops, clean-source allowance, decision deletion and restored connectivity.
- The eBPF test starts the actual pinned daemon with CAP_BPF/CAP_NET_ADMIN, attaches its XDP program to a disposable veth ingress interface, then verifies IPv4 ban propagation, early packet drops, unblocking after deletion and link detachment on daemon shutdown.

**Runtime results from run #49172815457:**
- Firewall Bouncer: live LAPI IPv4 and IPv6 decisions populated the timed sets; banned clients were dropped at Atlas-style nftables input rules, clean clients returned HTTP 200, and deleting the bans removed the set elements and restored connectivity. Diagnostics: [artifact 16700692859](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700692859).
- eBPF/XDP Bouncer: the daemon attached to a disposable veth ingress interface, blocked a live IPv4 ban while a clean source remained reachable, restored access after decision deletion, and detached its process-owned XDP link on daemon shutdown. Diagnostics: [artifact 16700935962](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700935962).

These tests make no changes to the hosted runner's production firewall rules or physical interfaces; all packet paths use disposable networks/namespaces. The XDP result proves behavior on the runner kernel and veth driver only, not compatibility with every physical NIC or IPv6 blocking. Both diagnostics artifacts are retained until December 20, 2026.


## Sonyl / Cache Depot — independent advanced caching

The Vinyl Cache 9.1.1 product mirrors private Forge's products/vinyl-cache/ reference definition. In System Atlas it is Sonyl, an optional independent Advanced Cache capability. It is not a HAProxy or APISIX module, and neither gateway is required to build or run it. Hapro and Luna can use their native caching with Sonyl disabled; either, both or neither can optionally route selected traffic to Sonyl.

The dedicated .github/workflows/sonyl-vinyl-cache.yml workflow runs the pinned source build, upstream test suite, build-stage cache tests and a disposable non-root runtime test with a read-only root filesystem. This evidence does not include gateway integration or production sizing.
