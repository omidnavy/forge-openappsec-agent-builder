# open-appsec Agent — reference artifact 0.1.0

This product is the open-appsec Agent and its required Nano services, built from the pinned upstream C++ source. It is a **separate product** from `openappsec-nginx-attachment`.

The Agent includes the orchestration service, HTTP Transaction Handler, Attachment Registration Manager and Agent Cache service. The NGINX attachment remains a separate dynamic-module artifact built against the exact APISIX Runtime NGINX ABI. The Agent is not copied into the APISIX Runtime or the attachment image.

## Pinned source

| Input | Value |
|---|---|
| Upstream repository | `https://github.com/openappsec/openappsec` |
| Commit | `c737e255c5f0c520cee99ab6b6df51c5f4e355a2` |
| Source commit date | 2026-12-02 |
| Upstream source license | Apache-2.0 |
| Forge artifact version | 0.1.0 |
| Target | linux/amd64, generic x86-64 |
| Builder/runtime base | Debian Trixie, digest-pinned |
| Package snapshot | 20261209T000000Z |
| YAML utility | mikefarah/yq v4.54.3, checksum-pinned |

The upstream source does not expose a conventional release version through its CMake version generator; it returns `private`. Forge therefore uses its own artifact version and records the exact upstream commit rather than inventing an upstream semantic version.

## Build execution

The authoritative product definition remains in this Forge directory. The isolated public build harness is [`omidnavy/forge-openappsec-agent-builder`](https://github.com/omidnavy/forge-openappsec-agent-builder), an execution mirror used only to access free public hosted runners while this private repository's included Actions compute is blocked. Its `Containerfile`, `build.sh`, and `source.lock` are kept byte-for-byte identical to the files in this directory; it contains no Forge history, System Atlas deployment configuration, or credentials.

The builder copies the Containerfile and source lock from this product directory. Its single-pass build script adds the generated GraphQL/Bison include workaround and a narrowly scoped, hash-recorded correction to the pinned upstream `nginx_conf_collector` CMake install rule. The exact patch and its SHA-256 are retained in the development artifact and build metadata.

Private GHCR publication is a separate, manual gate. Both OCI targets carry `org.opencontainers.image.source=https://github.com/omidnavy/forge` and are published under the dedicated package `ghcr.io/omidnavy/forge-openappsec-agent`, separate from the shared Forge package and all other products. The tags are `openappsec-agent-build-0.1.0-linux-amd64-generic` and `openappsec-agent-0.1.0-linux-amd64-generic`. The source label associates the package with this private Forge repository before its first publication.

Before pushing either image, the publisher starts the runtime image as a standalone container using the upstream-documented host-IPC baseline. It verifies the watchdog executable and process, the Agent Cache process, the HTTP Transaction Handler installer's success log, and the Docker-mode handler supervisor `k8s-log-file-handler.sh`. It also verifies that `liblzf.so.1` is available. The upstream Docker entrypoint runs the supervisor rather than requiring the native handler binary to appear as a process. This proves standalone service startup only; it is not proof of attachment registration or live traffic inspection.

The public execution mirror does not receive repository Actions access to the private package. Its manual publisher uses a short-lived personal access token (classic), stored only as the `GHCR_TOKEN` Actions secret, with `read:packages` and `write:packages` scopes. It checks that GHCR reports the package as private, confirms anonymous pulls are denied, and authenticates again to verify pull-back identity and contents. The token must be removed and revoked after publication and follow-up integration testing.

## Build boundary

Forge builds the upstream CMake project and its install packages from source. The runtime package set includes:

- Nano Agent / orchestration.
- HTTP Transaction Handler, which hosts the HTTP inspection logic.
- Attachment Registration Manager.
- Agent Cache.
- The upstream startup/installer scripts and their pinned configuration resources.

The Kubernetes-only smartsync and smartsync-shared-files services are not included. Optional Prometheus, central NGINX manager, CrowdSec auxiliary integration and SaaS management are not enabled by default.

The runtime image preserves the upstream entrypoint/installer behavior. It starts in standalone mode and uses the local configuration path. No SaaS registration token, API key, deployment credential, or downloaded advanced ML model is embedded.

The basic model and default policy resources are sourced from the pinned open-appsec repository/package. The separately downloaded advanced model is not included; it has a distinct license and distribution path. Operators must provide it separately when their deployment is entitled to use it.

The upstream installer at the pinned source commit still attempts to copy three files that are not present in the pinned source tree/package: `conf/cp-nano-ips-protections.json`, `resources/cp-ab.js`, and `resources/cp-csrf.js`. The installer logs copy/chmod errors for these paths but continues; the basic WAAP data and local policy load, and the tested body-size prevention path works. Forge does not synthesize security assets. IPS auxiliary protections and Anti-Bot/CSRF static-resource injection remain unverified and must not be assumed available until those assets are supplied by an authoritative upstream source.

## Runtime contract

The upstream installer explicitly requires UID 0 inside the container because it installs and configures the Nano services under `/etc/cp` and `/usr/lib`. This is container-root, not a request for host root. Use a rootless container engine or user-namespace remapping where appropriate; the final capability set remains subject to runtime validation.

| Purpose | Container path | Persistence |
|---|---|---|
| Agent configuration and local policy | `/etc/cp/conf` | Persistent writable mount |
| Agent data and learned state | `/etc/cp/data` | Persistent writable mount |
| Agent logs | `/var/log/nano_agent` | Persistent writable mount |
| Temporary files | `/tmp`, `/var/tmp` | Ephemeral writable tmpfs |

The Nano Agent and protected NGINX process must share the IPC namespace used by the attachment's shared-memory transport. The upstream Docker instructions state that `--ipc=host` is mandatory for this communication, and the official APISIX Compose example sets `ipc: host` on both the Agent and gateway. This is the documented upstream baseline, and it has a significant host-isolation tradeoff.

Forge will separately test a lower-privilege candidate: the Agent owns a private, shareable IPC namespace and only the APISIX Runtime joins it using a container-scoped IPC reference (Docker `container:<agent>` / Compose `service:<agent>`). This pairwise mode is an experimental compatibility hypothesis, **not an upstream-supported contract and not yet a supported System Atlas deployment mode**. It must pass Agent startup, attachment registration, shared-memory exchange, and real HTTP inspection against the exact APISIX Runtime and attachment artifacts before adoption. If it fails, Forge must surface the upstream host-IPC requirement and its isolation implications explicitly rather than silently switching to host IPC.

This Agent product targets the APISIX attachment and sets `registered_server=APISIX`, matching the official upstream APISIX Compose example. APISIX still uses the NGINX data plane and the separately built NGINX dynamic attachment. Generic NGINX deployments require a distinct `registered_server=nginx` configuration. The default command is `--standalone`; management tokens are opt-in and must be supplied at deployment time. The Agent does not enable the optional CrowdSec auxiliary integration by default.

## Attachment integration

The intended reference pair is:

1. `apisix-runtime` 1.4.3 / NGINX core 1.31.9.
2. `openappsec-nginx-attachment` 0.1.0.
3. `openappsec-agent` 0.1.0.

The attachment module and its private shared-library closure remain an independent artifact. The Agent is a separate container image. The integration gate must prove Agent initialization, HTTP Transaction Handler readiness, attachment registration, shared-memory transport, and an HTTP request passing through the real attachment. A module-load test alone does not prove that the Agent is inspecting traffic.

## Validation boundary

The artifact build validates source identity, CMake compilation, generation and presence of the four upstream service installer packages, package launchers, source-patch provenance, artifact checksums, and the runtime filesystem/entrypoint/environment contract. The separate standalone startup smoke test confirms the Agent watchdog and Docker-mode HTTP Transaction Handler supervisor start after the installer completes. Neither gate proves that the attachment registered or that real HTTP traffic is being inspected.

Separate runtime and cross-product gates must prove standalone Agent initialization, HTTP Transaction Handler readiness, attachment registration, shared-memory IPC, and an HTTP request passing through the exact APISIX Runtime and attachment artifacts from private GHCR.

## Reference definition and future CPU-specific outputs

The lasting reference definition is this product directory: Containerfile, build.sh, source.lock, and this validation record. The OCI images published to GHCR are disposable proof fixtures for build/runtime and downstream integration checks; they are not a substitute for the reference files or the final programme goal.

The current reference build is **generic x86-64 only**. `build.sh` accepts only `CPU_TARGET=generic` and applies `-march=x86-64 -mtune=generic -O2 -fPIC -Wall -Wno-terminate`; `source.lock` pins those exact flags for `linux/amd64`. The Containerfile's `CPU_TARGET` argument does not mean additional profiles are built in this phase. System Atlas targets x86 only; ARM and other non-x86 architectures are out of scope.

This generic reference configuration is not the final production image matrix. The future Forge application will generate optimized x86 CPU/microarchitecture-specific variants for each supported profile, using the appropriate compiler flags and matching dependency-provider builds. Those optimized variants are future application outputs; they are not required to complete or validate this generic reference.

## Validation status

**Build and standalone startup:** public-runner build [#49145416289](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49145416289) passed pinned-source fetch, artifact/provenance checks, exact generated-metadata-to-source.lock comparison, runtime contract, liblzf.so.1 presence, and standalone startup with the watchdog, Agent Cache, and HTTP Transaction Handler supervisor running. The upstream C++ test suite was not run.

**Private transfer proof:** publisher [#49150213110](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49150213110) rebuilt both OCI proof images, pushed them to the dedicated private package ghcr.io/omidnavy/forge-openappsec-agent, verified private visibility and anonymous-pull denial, and authenticated to pull both images back.

| Proof image | Tag | Published digest |
|---|---|---|
| Build/reference artifact | openappsec-agent-build-0.1.0-linux-amd64-generic | sha256:1836f99557bc89ecaee8ac358b2a3f424454175f79570dfeacec047193c8e3a9 |
| Runtime test image | openappsec-agent-0.1.0-linux-amd64-generic | sha256:458778caf5fc6c256dbc64da2a9d7599a108e27369eda02695593bd4a32cbc1d |

These digests identify the current proof images only. The authoritative deliverables remain the source-controlled Containerfile, build script, source lock, CPU-profile definition, and validation record.

**Corrected-image APISIX integration passed:** manual integration [#49151631906](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49151631906) pulled the corrected Agent artifact/runtime pair together with APISIX Runtime 1.4.3, APISIX 3.21.0, and NGINX attachment 0.1.0. It verified Agent metadata/environment use registered_server=APISIX, liblzf.so.1 availability, the Agent Cache process, the HTTP Transaction Handler process, and its attachment-specific shared-memory socket. Diagnostics confirm the Agent Cache and Handler processes were running, the socket was shared across Agent and gateway, and the NGINX attachment registered to the Nano service after six attempts.

The pinned local policy applied successfully. A benign request reached the disposable backend with HTTP 200. A 4 KB request exceeded the test-only 1 KB limit; the Handler debug log recorded "Http body size limit exceeded 4096/1024", and the workflow's explicit HTTP assertion received the expected HTTP 403. The diagnostics archive is attached to run #49151631906 (artifact ID 16691627593). This is validation of the upstream-documented host-IPC baseline only; the experimental private pairwise-IPC candidate remains unvalidated and unsupported.

The integration workflow emitted two shell "command not found" messages only while formatting its Markdown job summary: unescaped backticks in echo strings were interpreted as command substitutions. They occurred after the HTTP assertions had succeeded and did not change the successful test result. The summary output has since been changed to a literal heredoc to prevent recurrence.

**Reference build boundary:** this validation proves only the generic linux/amd64 x86-64 configuration. The future Forge application will produce optimized x86 CPU/microarchitecture-specific variants with matching dependency-provider builds. Those output variants have not been generated by this reference build. ARM and other non-x86 architectures are not System Atlas targets.

**Upstream resource limitation:** the pinned installer still attempts to copy three IPS/Anti-Bot/CSRF resource files absent from the source snapshot. It logs the copy/chmod errors but continues; the basic WAAP data/local policy load and tested body-size prevention path work. Forge does not synthesize security assets, and the corresponding auxiliary features are not claimed.
