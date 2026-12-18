# Rathole 0.5.0 — authenticated NAT traversal and reverse tunnel

**Forge product:** `rathole`  
**Upstream:** [rathole-org/rathole](https://github.com/rathole-org/rathole)  
**License:** Apache-2.0.

Rathole is an independent reverse-tunnelling utility. A server with a reachable address accepts tunnel connections; a client running behind NAT initiates an outbound connection and exposes selected services from that client through individually configured server-side listener ports. One executable supports both roles. The same service name and token must be configured at both ends.

This is not a general-purpose L7 gateway, WAF, service mesh, VPN, or firewall manager. It forwards explicitly configured TCP and UDP services. It has no build-time or runtime dependency on Hapro/HAProxy, Luna/APISIX, Sonyl/Vinyl Cache, CrowdSec, or another Atlas product. Its eventual Atlas station assignment remains a separate topology decision; the Forge product is kept under the upstream name Rathole for now.

## Upstream selection and source pin

The latest published GitHub release is still `v0.5.0`, published October 1, 2023. The maintained upstream `main` branch has continued to receive changes since that release. Forge therefore pins the later immutable commit `a292f7ed5402f840415fc6a53827da2f34337856` (August 23, 2026), not a moving branch and not the old release tag.

That revision includes dependency-lock updates, optional Rustls transport support, client IPv6 preference, build fixes, and subsequent maintenance changes. The Cargo package version remains `0.5.0`; Forge records the exact source commit alongside the version so that the post-release source state is unambiguous.

The upstream `Cargo.lock` blob is pinned as `95fb8ac46d121aeb16cb87d25badd65750067055`. The build verifies the checked-out Git commit and the committed Cargo lock blob before building.

## Build profile

- Target: generic `linux/amd64`, Rust target `x86_64-unknown-linux-gnu`.
- Base: digest-pinned Debian Trixie slim with a fixed Debian package snapshot.
- Compiler: Debian Rust `1.85.1` and Cargo `1.85.1` from that snapshot. Upstream's `rust-toolchain` file currently names `1.71.0`; Forge deliberately pins the newer Debian compiler explicitly rather than letting an unpinned toolchain float.
- Cargo lock mode: `--locked`.
- Enabled upstream features: `server,client,rustls,noise,websocket-rustls,hot-reload`.
- Disabled native TLS features: `native-tls` and `websocket-native-tls`; this reference does not introduce OpenSSL as a Rathole build dependency.
- Rust CPU baseline: `-C target-cpu=x86-64`, with RELRO and immediate binding linker flags.

The pinned upstream repository contains checked-in TLS test fixtures that expired in July 2026. Before running the complete upstream test suite, the disposable builder regenerates the CA/server/PKCS#12 fixtures using the upstream helper, verifies their validity and chain, and restores the original tracked files before the release build. This prevents Rathole's retry loop from waiting indefinitely on an expired test certificate. The OpenSSL command-line utility is a build-time test-fixture tool only; the Rustls-enabled Rathole binary is not linked against OpenSSL. The test command is bounded by a 10-minute timeout.

The test and build commands follow the upstream Rustls feature combination used by the upstream CI:

```sh
timeout --signal=INT --kill-after=15s 10m cargo test --locked --no-default-features \
  --features server,client,rustls,noise,websocket-rustls,hot-reload

cargo build --release --locked --no-default-features \
  --features server,client,rustls,noise,websocket-rustls,hot-reload
```

The `artifact` stage exports the source-built executable, provenance metadata, source lock, and Apache-2.0 license notice. The runtime stage contains the executable and runtime CA certificates, not the Rust compiler or Cargo.

## Runtime model: one binary, two roles

Rathole's mode is selected at launch:

- Server: `rathole --server /etc/rathole/server.toml`.
- Client: `rathole --client /etc/rathole/client.toml`.
- Key generation: `rathole --genkey`.

The server listens on its control address (the common example uses TCP port `2333`). Each configured server service has its own bind address and protocol. The client initiates the connection to the server and maps each matching service to a local address behind NAT. Forwarded ports are configuration-specific, not fixed image ports; publish or firewall the control port and every intended server-side service port deliberately.

The container has one entrypoint and no baked-in server or client config. Mount a deployment-owned TOML file read-only, then choose the role explicitly. There is no implicit environment-variable interpolation of tokens or key material in the TOML configuration.

Example Podman/Docker server invocation:

```sh
podman run --rm --network host --read-only \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --mount type=bind,src=/secure/rathole/server.toml,dst=/etc/rathole/server.toml,ro \
  forge/rathole:0.5.0 --server /etc/rathole/server.toml
```

Use the equivalent client invocation with the client config. The reference runs as UID/GID `65532:65532`, drops all Linux capabilities, supports a read-only root filesystem, and needs no writable runtime directory. The image sends SIGINT on stop so Rathole can handle its upstream Ctrl-C shutdown path. The default `RUST_LOG` is `info`.

For host-native systemd deployment, upstream supplies unit examples for normal, server, and client modes. Its guidance recommends restricting config-file permissions because those files contain service tokens and private keys. Forge does not install or enable a host service automatically.

## Transport security and secret handling

Rathole's default transport is plain TCP. **Do not use that default across an untrusted network.** The product build includes both Noise and Rustls transports, but deployment configuration must select and validate the desired secure transport.

The shipped server/client examples demonstrate mutually authenticated `Noise_KK_25519_ChaChaPoly_BLAKE2s`:

1. Generate a server keypair and a separate client keypair with `rathole --genkey`.
2. Put the server private key and client public key in the server's Noise config.
3. Put the client private key and server public key in the client's Noise config.
4. Configure a long random token for each service, matching only between that service's client and server entries.
5. Restrict server-side bind addresses with the host firewall; do not expose a forwarded service more broadly than intended.

Never use the example placeholders or public upstream demo key material as deployment secrets. Keep TOML files owner-readable only (for a host service, upstream recommends mode `0600`; for a container, mount a read-only secret file readable by UID 65532). Do not put keys or tokens in image layers, build arguments, CI logs, or public source-control history. Rotate tokens and keypairs using your deployment's secret-management procedure.

Rathole does not manage nftables, host firewall rules, public DNS, or external access-control policy. Atlas retains ownership of those controls. The server's control listener and each service listener must be allowed deliberately by the host/network policy.

## Runtime contract

| Property | Reference |
|---|---|
| Binary | `/usr/local/bin/rathole` |
| Process user/group | `65532:65532` |
| Root filesystem | Read-only compatible |
| Linux capabilities | None required; drop all |
| Writable runtime paths | None required |
| Stop signal | SIGINT |
| Default control listener in examples | TCP 2333 |
| Forwarded services | Explicit per-service TCP or UDP bind addresses |
| Config path in examples | `/etc/rathole/server.toml` or `/etc/rathole/client.toml` |
| Logs | stdout/stderr; `RUST_LOG` controls verbosity |
| TLS trust store | Runtime CA certificates present |

For a host-native high-connection service, set the process file-descriptor limit deliberately. Upstream systemd examples use `LimitNOFILE=1048576`; the appropriate limit depends on expected concurrent control/data channels and host capacity.

## Optional integrations and boundaries

- Hapro and Luna may route application traffic to a service reached through Rathole, but neither gateway is linked to Rathole at build time or required for either endpoint to start.
- Sonyl may be reached through a tunnel if a deployment explicitly configures a service for it; it does not depend on Rathole.
- CrowdSec can protect the host or exposed service through separately configured controls; Rathole does not install a bouncer or alter firewall policy.
- High availability, routing failover, key rotation, secret distribution, firewall ownership, and gateway-specific adapters remain deployment/integration concerns and are not claimed by the standalone product proof.

## Validation plan and status

The reference requires:

1. Source commit and Cargo lock verification.
2. Upstream Cargo tests with the selected Rustls/Noise/WebSocket features.
3. Binary version, artifact and dynamic-link inspection.
4. A real mutual Noise KK handshake between a server and a client process.
5. TCP and UDP service round trips.
6. Repeating the tunnel test with the actual container image running as UID 65532 with a read-only root filesystem, all capabilities dropped, and no-new-privileges enabled.

**Status: generic linux/amd64 reference build and runtime validation passed.** Public execution-mirror [workflow run #49339412829](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49339412829) passed the full upstream Cargo test suite, release binary/version and dynamic-link checks, authenticated Noise KK handshakes, TCP and UDP forwarding in both build-stage and actual-container tests, and runtime hardening checks (UID/GID `65532:65532`, read-only root filesystem, all capabilities dropped, and no-new-privileges). The proof is a local two-container tunnel test; it does not claim deployment across an external NAT, production firewall integration, or host systemd boot/restart validation. The public mirror is only a disposable validation harness; private Forge remains the source of truth.
