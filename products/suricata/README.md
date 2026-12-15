# Suricata 8.0.8 — Surita, Network Inspection and Inline IPS

Forge reference build for Suricata as **Surita**, System Atlas's network inspection engine. Its default profile is passive observation/IDS; the same binary also supports AF_PACKET Layer 2 IPS and NFQUEUE Layer 3 IPS.

Surita inspects and decodes traffic, detects signatures, extracts flow/network metadata, and writes EVE JSON. In explicitly selected IPS profiles, it can also enforce blocking rules inline. **Ricata** is the optional CrowdSec Suricata Hub collection that parses the EVE observations and reports scenarios to Mission Control.

## Atlas responsibility boundary

| Concern | Owner |
|---|---|
| Traffic mirroring and packet visibility | Deployment/host network |
| Deep inspection, IDS, and selected inline IPS modes | Surita (Suricata) |
| Signatures and ruleset lifecycle | System Atlas |
| EVE JSON observations | Surita |
| Parsing and scenario generation | Ricata (CrowdSec Suricata Collection) |
| Correlation and decision lifecycle | Mission Control (CrowdSec Engine + LAPI), optional |
| Firewall policy and NFQUEUE steering | Atlas Guardians; Surita enforces only its selected IPS rules |

The default profile is observe/IDS. This build enables AF_PACKET IDS, AF_PACKET paired-interface Layer 2 IPS, and NFQUEUE Layer 3 IPS. NFLOG, AF_XDP, eBPF/XDP, DPDK, PF_RING, and Netmap remain disabled. It does not configure firewall rules, create queues, manage forwarding, or bundle an external ruleset.

The Passive Observation Station is optional. Suricata does not require Hapro, Luna, Mission Control, or another Atlas product to perform local observation. Ricata and Mission Control are separate optional integrations.

## AF_PACKET Layer 2 IPS

AF_PACKET inline IPS uses a pair of interfaces. Configure each with `copy-mode: ips` and set `copy-iface` to its peer. Suricata inspects traffic received on one side and forwards it through the other; no NFQUEUE firewall steering is involved. Keep the two links' MTUs compatible, use distinct cluster IDs, and follow the upstream guidance for offload settings and stream-inline mode. Only rules with blocking actions such as `drop` or `reject` prevent traffic.

Illustrative configuration:

```yaml
af-packet:
  - interface: eth0
    cluster-id: 98
    cluster-type: cluster_flow
    copy-mode: ips
    copy-iface: eth1
  - interface: eth1
    cluster-id: 99
    cluster-type: cluster_flow
    copy-mode: ips
    copy-iface: eth0
```

## NFQUEUE Layer 3 IPS

The binary is built with NFQUEUE support and dynamically links Debian's `libnetfilter_queue` and `libnfnetlink` libraries. Start Surita with the queue number(s) configured by the host firewall, for example:

```sh
suricata -c /etc/suricata/suricata.yaml -q 0
```

The host firewall must explicitly queue intended traffic. Atlas Guardians owns the nftables/iptables rules; Surita does not create or alter them. Surita and the firewall queue must be in the same network namespace.

**Queue availability is a fail-mode decision.** Without a firewall queue-bypass option, traffic sent to a queue with no userspace listener can be dropped. With bypass enabled, traffic can continue when Surita is unavailable, but it will not be inspected or blocked during that outage. Atlas must choose this trade-off per deployment. NFQUEUE is separate from NFLOG, which remains disabled. See the [official Suricata 8.0.8 Linux IPS/inline setup](https://docs.suricata.io/en/suricata-8.0.8/ips/setting-up-ipsinline-for-linux.html).

## Pinned inputs

| Input | Pin |
|---|---|
| Suricata | `8.0.8` |
| Upstream commit | `89d2ac5e371873c32c8acbd7a02170a99c39bb0c` |
| Upstream tag object | `cb4edf46f2150e0fc2cc73cbea8fb189ab48459b` |
| Rust lock template | `rust/Cargo.lock.in`, Git blob `6cd2b598580f57e0bfcebe5d67425d1d65fd3744` |
| Vectorscan | `5.4.14`, commit `57b313cfe740395ccfeb902951d3805592be115f` |
| PCRE2 provider | `pcre2-shared` 10.49 |
| zlib provider | `zlib-shared` 1.4 |
| Debian packages | Snapshot `20261209T000000Z` |
| Target | Generic x86-64, `linux/amd64` |

GitHub does not report the Suricata annotated tag signature as verified (`bad_email`). Forge therefore does not claim cryptographic signature verification for this source. The immutable target commit and critical Git blob IDs are checked by the build.

## Dependency decisions

Forge builds Vectorscan as a separate shared provider. Suricata's `libhs`/Hyperscan-compatible detection is tested at configure time and again by `suricata --build-info` and an actual signature scan. The provider's upstream CMake `unit` target is executed directly under a hard timeout.

Suricata consumes the existing Forge PCRE2 10.49 shared provider (8-bit, Unicode, JIT) and zlib 1.4 shared provider. Their development and runtime interfaces are copied explicitly; Debian PCRE2/zlib development packages are not substituted.

NFQUEUE uses Debian's `libnetfilter-queue-dev` and `libnfnetlink-dev` for the build, with `libnetfilter-queue1` and `libnfnetlink0` in the runtime image. These are userspace interfaces to the kernel queue; Forge does not custom-compile them for performance. Their versions are fixed by the Debian snapshot, and final dynamic dependencies are checked. Other pinned Debian dependencies include libpcap, libyaml, Jansson, libmagic plus its magic database, libcap-ng, cbindgen 0.27.0, and the Rust/C toolchain. This Suricata tag does not bundle generated Rust C headers, so cbindgen is required to generate them. The Rust lock template is source-pinned and Cargo's `--locked` mode is enforced during fetch/build/test.

A separate libhtp product is not built: the Suricata 8.0.8 source tree includes its Rust HTTP implementation. The runtime image preserves the BSD, MIT and Boost license notices from all source-built providers alongside Suricata's GPL notice.

## Runtime contract

- Image user: UID/GID `65532:65532`.
- Read-only root filesystem supported.
- Writable paths: `/var/log/suricata`, `/var/lib/suricata`, and transient `/run`.
- Configuration: `/etc/suricata/suricata.yaml`.
- EVE JSON: `/var/log/suricata/eve.json`.
- Stop signal: SIGINT.
- No default rules are baked into the image. Atlas owns ruleset pinning, validation, distribution and rollback.

For passive AF_PACKET IDS, point Surita at a mirrored/SPAN or otherwise receive-only interface. A host-network example is:

```sh
docker run -d --name surita \
  --network host \
  --read-only \
  --cap-drop=ALL \
  --cap-add=NET_RAW \
  --cap-add=NET_ADMIN \
  --security-opt=no-new-privileges \
  --mount type=bind,src=/srv/atlas/suricata/etc,dst=/etc/suricata,readonly \
  --mount type=bind,src=/srv/atlas/suricata/rules,dst=/var/lib/suricata/rules,readonly \
  --mount type=bind,src=/srv/atlas/suricata/log,dst=/var/log/suricata \
  localhost/forge/suricata:8.0.8-generic \
  -c /etc/suricata/suricata.yaml --af-packet=mirror0
```

`CAP_NET_RAW` is needed for packet sockets; `CAP_NET_ADMIN` may be needed when the interface must be placed into promiscuous mode. Grant only the capabilities required by the chosen capture setup. Offline PCAP processing requires neither capability.

The shipped upstream YAML includes an illustrative AF_PACKET interface name. Atlas must generate the actual interface/rules configuration and mount it read-only. Surita should receive mirrored traffic; do not bridge production traffic through her.

## Ricata / CrowdSec integration

The matching pinned CrowdSec Hub snapshot already contains `crowdsecurity/suricata`. Forge adds that collection to the CrowdSec curated Hub selection manifest, but the manifest records available items—it does **not** auto-install every item. The collection remains opt-in:

```sh
cscli hub install crowdsecurity/suricata
```

The example acquisition file is `runtime/crowdsec-acquisition.yaml.example`. It reads `/var/log/suricata/eve.json`; share that file with CrowdSec read-only. Ricata parses Suricata EVE alert events and applies its upstream scenarios. Mission Control is only required when the deployment chooses to run the CrowdSec engine/LAPI; Surita can observe independently.

## Validation contract

The build verifies source/tag/critical blob pins, pinned Rust lockfile, provider paths and build features. It runs bounded upstream `make check`, validates the generated YAML, and executes a synthetic Ethernet/IPv4/TCP/HTTP PCAP through Suricata. The smoke rule uses SID 9000001; the test requires both an EVE alert and an HTTP EVE event.

The public runtime test repeats the PCAP/EVE assertion in the actual image as UID/GID 65532, with a read-only root, all capabilities dropped, `no-new-privileges`, and only explicit writable mounts. Build metadata and runtime checks also require NFQUEUE support and resolved netfilter libraries.

Proof boundaries: generic `linux/amd64` only. CI proves the source build, compiled AF_PACKET/NFQUEUE support, linked runtime libraries, and hardened offline PCAP/EVE processing. The live loopback NFQUEUE integration test also passed: using disposable nftables steering, Surita allowed one queued flow to reach its local server, dropped a second flow under a Suricata `drop` rule, and emitted EVE SID 9000002 with `alert.action=blocked` (public mirror workflow [run #49464499817](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49464499817)). This validates the container/kernel NFQUEUE verdict path in that CI environment, not deployment-specific firewall correctness. Physical-NIC capture, AF_PACKET inline forwarding on a physical pair, throughput/packet-loss measurements, production ruleset efficacy, and a full end-to-end CrowdSec LAPI scenario remain outside the current proof boundary.
