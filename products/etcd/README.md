# etcd v3.7.4 — distributed key-value store

**Forge product:** `etcd`  
**Upstream:** [etcd-io/etcd](https://github.com/etcd-io/etcd)  
**License:** Apache-2.0.

etcd is a distributed, strongly consistent key-value store built around the Raft consensus algorithm. It is an independent infrastructure product; Forge builds the upstream server and its two operational tools, `etcdctl` and `etcdutl`.

## System Atlas relationship and optionality

etcd is a configuration-store option for Apache APISIX **traditional** and **decoupled** deployment modes. APISIX standalone file-driven mode uses local YAML/JSON configuration, and standalone API-driven mode keeps configuration in memory; neither requires etcd as its configuration store.

This Forge product therefore has no unconditional dependency edge from APISIX. An Atlas deployment selects etcd only when the chosen APISIX configuration-provider mode requires it. etcd itself does not depend on APISIX, HAProxy, CrowdSec, Sonyl/Vinyl Cache, Rathole, or another Atlas product.

APISIX talks to etcd's v3 API through the gRPC gateway. The reference explicitly enables `enable-grpc-gateway`; the provided deployment example uses HTTPS and mutual TLS. Do not expose an unauthenticated etcd client or peer listener to an untrusted network.

## Upstream selection and complete source pin

- Release: `v3.7.4`, published November 19, 2026.
- Annotated signed tag object: `09cbd4bd1a4dcffc20c051393b02bb39a5ddf8ae`.
- Tag target commit: `2e8a5c99e4982c8d4c521be15364ea4c5c68a489`.
- GitHub reports the upstream tag signature as verified.
- License: Apache-2.0; the upstream LICENSE blob is separately pinned.
- The lock records exact Git blob IDs for every root/workspace `go.mod`, `go.sum`, `go.work`, and `go.work.sum` file, including the API, client, server, tools, and test modules. The build rechecks those IDs in the checked-out source tree.

The immutable release tag is used rather than the moving `release-3.7` branch. Its `go.work` toolchain directive selects Go `1.26.11`; Forge downloads that exact official toolchain archive and verifies its SHA-256 before building.

## Build profile

- Target: generic `linux/amd64`, `GOOS=linux`, `GOARCH=amd64`.
- `CGO_ENABLED=0`; upstream build script compiles static Go binaries.
- Build uses upstream `scripts/build.sh`, producing `etcd`, `etcdctl`, and `etcdutl`.
- `-trimpath`, `-installsuffix=cgo`, and `-mod=readonly`.
- The generic x86-64 reference does not use `-march=native`.
- The final runtime is `scratch`: only the three binaries, CA bundle, passwd/group records, example config, source lock, metadata and license notice are copied forward. No Go toolchain, shell, or package manager is present.

The upstream unit test pass is run across the modules in the upstream workspace, with a 25-minute hard outer timeout and the upstream per-test timeout set to three minutes. The race detector is disabled for this CGO-free static reference. This is not a claim that every upstream integration, e2e, robustness, or multi-member test category ran.

## Runtime interface

| Property | Reference |
|---|---|
| Server binary | `/usr/local/bin/etcd` |
| Client CLI | `/usr/local/bin/etcdctl` |
| Snapshot utility | `/usr/local/bin/etcdutl` |
| Runtime user/group | `65532:65532` |
| Writable path | `/var/lib/etcd` only |
| Client port | TCP 2379 |
| Peer port | TCP 2380 |
| Root filesystem | Read-only compatible |
| Linux capabilities | None required; drop all |
| Stop signal | SIGTERM |
| Configuration | Deployment-owned YAML at `/etc/etcd/etcd.yaml` |
| Secrets | Deployment-owned TLS files mounted read-only |

Mount a persistent writable volume at `/var/lib/etcd`. Mount the deployment's YAML configuration at `/etc/etcd/etcd.yaml` and its certificate/key files at the paths referenced by the config. The private key files must be readable by UID 65532; do not make a secret world-readable merely to satisfy the container. Configure ownership and restrictive permissions on the host/secret provider.

The included [etcd.yaml.example](etcd.yaml.example) is a single-member bootstrap example. Replace hostnames, tokens, certificate paths and all placeholders before deployment. For a multi-member cluster, use the same complete initial-cluster membership map on every new member, unique member names/peer URLs, properly scoped certificates, and an intentional quorum/backup plan. Do not clone a live member's data directory to manufacture another member.

## Security and operations

- Both client and peer examples use TLS and require client certificates signed by their configured trusted CA.
- Client and peer listeners are explicitly HTTPS in the example. Certificates must include the advertised DNS names or IP addresses in their SANs.
- Client-certificate authentication is transport authentication, not an etcd role model. For shared or multi-tenant environments, enable etcd authentication and grant APISIX only the required key-prefix permissions; do not assume that trusting a client CA automatically creates least-privilege authorization.
- APISIX's etcd endpoint must use HTTPS and trust the correct client CA/certificate configuration. Ensure `enable-grpc-gateway: true` remains enabled for APISIX's HTTP v3 API path.
- etcd does not configure host firewalls, public DNS, certificates, secret distribution, cluster membership, snapshots, or backup retention. Atlas/deployment automation owns those concerns.
- Persist and back up the data directory. Use `etcdctl snapshot save` and validate snapshots with `etcdutl snapshot status`; a copied live data directory is not a substitute for an application-consistent snapshot.
- Set alerting/monitoring, compaction, quota, defragmentation and backup-retention policies based on the deployment's workload. This generic reference does not silently choose production values for them.

## Validation plan and status

The reference smoke test is designed to:
1. Start a real etcd process with mutual-TLS client and peer transport settings.
2. Check endpoint health and perform an `etcdctl` key/value write and read.
3. Exercise HTTPS `/v3/kv/put` and `/v3/kv/range` through the gRPC gateway using a client certificate.
4. Save a snapshot and inspect it with `etcdutl snapshot status`.
5. Restart the same single member gracefully and confirm the key/value remains available.
6. Repeat those checks in the built image as UID 65532 with a read-only root filesystem, all capabilities dropped and no-new-privileges enabled.

**Status: reference definition in progress; no successful build or runtime test is claimed yet.** The above is the validation contract, not a result. The first public execution workflow must pass before this product is considered proven.

**Proof boundary:** this single-member smoke test does not validate a multi-member quorum, member replacement, failover under partition, production workload sizing, disaster recovery, external DNS/firewall policy, APISIX end-to-end integration, or target-host systemd lifecycle. Those remain separate integration/operational gates.
