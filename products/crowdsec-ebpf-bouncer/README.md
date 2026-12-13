# CrowdSec eBPF/XDP Bouncer — experimental host-native artifact

Forge product for the upstream CrowdSec eBPF Bouncer, pinned to main commit ccbaff2a9d2b36f773e04a50f975c961f8c51138 (September 17, 2025). Upstream has no release tag at this pinned revision, so Forge identifies the build as 0.0.0-20250917+ccbaff2.

This product is **built inside a container and exported as a host-native bundle**. The host runs the static Go daemon directly under systemd; the daemon loads the embedded eBPF program and attaches it to the selected network interface. It is not a runtime container, and Docker or Podman is not needed on the Atlas host.

## Why this is experimental

The current pinned upstream implementation has material limitations:
- The XDP C program parses Ethernet IPv4 frames only. IPv6 packets pass through; IPv6 decisions are explicitly skipped in the Go decision handler.
- One interface is configured by name.
- The process owns the XDP link and closes/detaches it when the daemon exits. The service must stay alive and systemd restart is the recovery mechanism; the current source does not pin the link/maps for independent persistence.
- The blacklist is a BPF hash map with 16,777,216 maximum entries. This can have a substantial kernel-memory footprint; it must be measured and capacity-reviewed before use.
- Driver/native XDP availability is host/NIC/kernel dependent. The current source does not provide a verified automatic nftables fallback.

For those reasons this is an **optional IPv4 fast-path experiment**, not the baseline firewall and not a production-ready dual-stack control. Keep the CrowdSec Firewall Bouncer running independently for full IPv4/IPv6 enforcement. The two bouncers use separate API credentials and independent LAPI streams; this package does not unify their decisions or implement automatic fallback.

## Build profile and output

| Input | Locked value |
|---|---|
| Upstream source | ccbaff2a9d2b36f773e04a50f975c961f8c51138 |
| Go module baseline | 1.24.1 |
| Required Go toolchain | 1.24.4 |
| Forge builder | Digest-pinned Go 1.24.4 Bookworm |
| BPF compiler | Clang/LLVM and libbpf headers from a pinned Debian snapshot |
| CGO | Disabled |
| Target | linux/amd64, generic x86-64 |
| Output | Host-rootfs bundle and SHA-256 file |

The build runs the upstream code generation step for little-endian and big-endian BPF targets, compiles the daemon, runs upstream Go tests, verifies static ELF linkage, and retains both generated BPF ELF objects and their section listings for inspection. Debian exposes x86-64 UAPI asm headers under its multiarch include directory, so the build container creates the temporary symlink /usr/include/asm to /usr/include/x86_64-linux-gnu/asm for Clang's BPF target; no upstream source is patched. It preserves the upstream MIT Go license and GPL-3.0-only BPF program license, plus collected third-party notices.

## Host requirements and privilege boundary

The shipped unit is intentionally not enabled or started by the installer. To evaluate the daemon, an operator must supply:
- A kernel that supports BPF program loading and XDP. On kernels with the capability split (Linux 5.8 and later), the unit grants CAP_BPF and CAP_NET_ADMIN. Older kernels may require a different privilege model; this reference does not silently grant CAP_SYS_ADMIN.
- A supported network driver/interface and an explicit XDP attach mode validation. The shipped config uses eth0 only as a placeholder; replace it with the real ingress interface.
- A private LAPI URL and a dedicated API key for this eBPF bouncer.
- A capacity assessment for the 16M-entry blacklist map.

The unit runs as root but bounds the process capabilities to CAP_BPF and CAP_NET_ADMIN, sets an unlimited memlock limit, and enables systemd hardening. Do not broaden privileges without a measured kernel compatibility reason.

## Validation boundary

The build/package gate validates the exact source pin, module integrity, upstream Go tests, generated BPF object presence and ELF inspection, static daemon linkage, license retention, no-secret checks and staged installer. The public runtime lab now also tested the actual exported daemon against a disposable Linux veth pair: the daemon attached an XDP program to the host-side ingress interface, received a live IPv4 ban through CrowdSec LAPI, dropped traffic from the banned source while a clean source remained reachable, removed the ban and restored connectivity, then detached its process-owned XDP link when stopped. Build and runtime tests passed in [public run #49172815457](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457). The host bundle is [artifact 16700534009](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700534009); runtime diagnostics are [artifact 16700935962](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49172815457/artifacts/16700935962). Artifacts are retained through December 20, 2026.

The runtime proof is limited to the GitHub runner kernel and a disposable veth interface. It does not establish compatibility with every physical NIC/driver, hardware-offload behavior, IPv6 XDP enforcement, map-memory capacity under production load, or crash/restart recovery across a daemon restart. Before production consideration, test the target NIC/driver and kernel, measure the 16M-entry map footprint, add and validate IPv6 support, and engineer durable/pinned map/link recovery. Keep the dual-stack nftables Firewall Bouncer active throughout.

## Artifact usage

The versioned tar.gz contains a rootfs tree plus install.sh and uninstall.sh. The installer preserves existing config and leaves the service disabled. After installing, set the interface and LAPI credentials, check kernel/NIC compatibility and map-memory impact, then manually enable the service only in a controlled test environment.
