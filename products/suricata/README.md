# Suricata 8.0.8 — Surita, Passive Observation Station

Forge reference build for Suricata as **Surita**, System Atlas's passive network observer.

Surita inspects mirrored traffic, decodes protocols, detects signatures, extracts flow/network metadata, and writes EVE JSON. She does not sit in the forwarding path and does not enforce decisions. **Ricata** is the optional CrowdSec Suricata Hub collection that parses the EVE observations and reports scenarios to Mission Control.

## Atlas responsibility boundary

| Concern | Owner |
|---|---|
| Traffic mirroring and packet visibility | Deployment/host network |
| Passive capture and deep inspection | Surita (Suricata) |
| Signatures and ruleset lifecycle | System Atlas |
| EVE JSON observations | Surita |
| Parsing and scenario generation | Ricata (CrowdSec Suricata Collection) |
| Correlation and decision lifecycle | Mission Control (CrowdSec Engine + LAPI), optional |
| Firewall and inline enforcement | Atlas Guardians, never Surita |

This reference is passive-only. NFQUEUE, NFLOG, AF_XDP, eBPF/XDP, DPDK, PF_RING, and Netmap are disabled. The build enables AF_PACKET live capture and PCAP-file replay. It does not configure firewall rules, forward packets, or bundle an external ruleset.

The Passive Observation Station is optional. Suricata does not require Hapro, Luna, Mission Control, or another Atlas product to perform local observation. Ricata and Mission Control are separate optional integrations.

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

The following dependencies remain pinned Debian packages: libpcap, libyaml, Jansson, libmagic plus its magic database, libcap-ng, cbindgen 0.27.0, and the Rust/C build toolchain. This Suricata tag does not bundle generated Rust C headers, so cbindgen is required to generate them. The Rust lock template is source-pinned and Cargo's `--locked` mode is enforced during fetch/build/test.

A separate libhtp product is not built: the Suricata 8.0.8 source tree includes its Rust HTTP implementation. The runtime image preserves the BSD, MIT and Boost license notices from all source-built providers alongside Suricata's GPL notice.

## Runtime contract

- Image user: UID/GID `65532:65532`.
- Read-only root filesystem supported.
- Writable paths: `/var/log/suricata`, `/var/lib/suricata`, and transient `/run`.
- Configuration: `/etc/suricata/suricata.yaml`.
- EVE JSON: `/var/log/suricata/eve.json`.
- Stop signal: SIGINT.
- No default rules are baked into the image. Atlas owns ruleset pinning, validation, distribution and rollback.

For passive AF_PACKET capture, point Surita at a mirrored/SPAN or otherwise receive-only interface. A host-network example is:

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

The public runtime test repeats the PCAP/EVE assertion in the actual image as UID/GID 65532, with a read-only root, all capabilities dropped, `no-new-privileges`, and only explicit writable mounts.

Proof boundaries: generic `linux/amd64` only; offline PCAP replay and compiled AF_PACKET support are validated. The workflow does not claim capture from a physical mirrored NIC, packet-loss/throughput measurements, production ruleset efficacy, or a full end-to-end CrowdSec LAPI scenario. No IPS/NFQUEUE/XDP/firewall enforcement is claimed.
