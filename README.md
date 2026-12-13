# Forge open-appsec Agent builder

This public repository is a minimal, isolated execution mirror for building and testing the open-appsec Agent reference definition stored authoritatively in Forge at `products/openappsec-agent/`.

**This repository is not the product source of truth and its OCI images are not the project deliverable.** The durable reference deliverables are the Forge Containerfile, build script, source lock, dependency/runtime contract, CPU-profile definition, and validation documentation. The public mirror exists to run disposable proof builds and downstream integration checks on free public GitHub-hosted runners.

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

## Validation boundaries

- The upstream C++ test suite has not been run.
- The pinned upstream installer still attempts to copy IPS/Anti-Bot/CSRF resource files absent from the pinned source snapshot; these auxiliary features are not claimed.
- The successful build and integration cover generic x86-64 only.
- The build/publisher workflow verifies the reference definition and test image; it does not complete the wider Forge product corpus or implement the Forge application.
