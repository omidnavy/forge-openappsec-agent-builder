# Forge open-appsec Agent builder

This public repository is a minimal, isolated build harness for the open-appsec Agent reference artifact.

It builds from the source commit pinned in `products/openappsec-agent/source.lock`. The Agent is a separate product from the NGINX attachment. This repository contains only the Agent build inputs and its build workflow; it does not contain Forge's private repository history or System Atlas deployment configuration.

## Build

The workflow uses a standard `ubuntu-latest` GitHub-hosted runner, Docker Buildx, and a pinned Debian snapshot. Standard GitHub-hosted runners are free for public repositories.

A push to `main` builds and verifies the build-artifact and runtime images locally on the runner. It does not publish an image or upload publicly accessible build artifacts.

## Product inputs

- This Agent product targets APISIX and sets `registered_server=APISIX`, matching the official upstream APISIX Compose deployment. Generic NGINX is a different registration target.
- The first published image pair used `registered_server=nginx`; it was historical generic-NGINX output. Publisher run [#49138844629](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49138844629) has since overwritten both private tags with the APISIX-configured images.

- The Containerfile and `source.lock` are copied from Forge PR #11.
- The build script keeps the GraphQL generated-header include workaround and stages generated Bison support headers in the disposable source checkout.
- It also applies one narrowly scoped, deterministic CMake install-rule correction for the pinned upstream `nginx_conf_collector` target. The exact patch is retained in the development artifact and its SHA-256 is recorded in generated metadata.
- The upstream source commit, Debian package snapshot, yq release and checksums are pinned in `source.lock`.
- Upstream source license: Apache-2.0. Upstream third-party and EULA notices are retained in the generated image artifacts.

## Validation boundary

APISIX-targeted public build [#49142719333](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49142719333) completed successfully with `registered_server=APISIX`. It freshly fetched the pinned source commit, built both OCI targets, verified provenance/checksums and the runtime contract, and passed the standalone startup smoke test. The test confirmed the watchdog, HTTP Transaction Handler supervisor and Agent Cache process remain running. The runtime image includes Debian `liblzf1` and passed the `liblzf.so.1` presence check. The upstream C++ project's test suite is not claimed as run. Earlier build [#49132347849] used `registered_server=nginx` and remains historical generic-NGINX evidence only.

## APISIX traffic integration

The workflow `.github/workflows/agent-apisix-integration.yml` is manual-only. Run it from `main` after the corrected Agent images have been published and pulled back successfully.

It pulls the exact private Forge artifacts for APISIX Runtime 1.4.3, APISIX 3.21.0 and open-appsec NGINX Attachment 0.1.0, plus the APISIX-configured Agent artifact/runtime pair. It assembles a disposable gateway image, loads the attachment through APISIX's main-configuration snippet, and starts the Agent and gateway using the upstream-documented host-IPC baseline.

The test mounts the pinned upstream local policy into `/ext/appsec`, applies it in a disposable environment, verifies a benign request reaches the backend, then verifies a test-only oversized request is blocked. It uploads logs, shared-memory listings and process diagnostics when the run finishes. No production service or policy is changed.

The workflow has read-only repository/package use; it does not push or modify any image. It validates the upstream host-IPC path only. The experimental private pairwise-IPC candidate remains unsupported until tested separately.

**Verified traffic integration:** run [#49142728050](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49142728050) completed successfully against APISIX Runtime 1.4.3, APISIX 3.21.0, NGINX Attachment 0.1.0, and the APISIX-configured Agent image. It verified the HTTP Transaction Handler process and attachment-specific shared-memory socket; a benign request reached the backend (HTTP 200), and a test-only 4 KB request was blocked (HTTP 403) under a pinned 1 KB body-size policy. The test used upstream-documented host IPC. The experimental private pairwise-IPC candidate remains unvalidated.

**Final metadata-corrected build passed:** build [#49145416289](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49145416289) passed source fetch, artifact/provenance checks, exact metadata-to-lock comparison, runtime contract, `liblzf.so.1` presence, and standalone startup with Agent Cache and the HTTP Transaction Handler supervisor running. The private GHCR tags still point to the older image; run the manual publisher to replace them before the final integration rerun.

## Private GHCR publication

The normal build workflow does not push images. The separate `.github/workflows/publish-agent.yml` workflow is manual-only and rebuilds and validates the artifact and runtime images before publishing them to the dedicated private package `ghcr.io/omidnavy/forge-openappsec-agent`:

- `openappsec-agent-build-0.1.0-linux-amd64-generic`
- `openappsec-agent-0.1.0-linux-amd64-generic`

Both images carry `org.opencontainers.image.source=https://github.com/omidnavy/forge`. That links the package to the **private Forge repository**, not this public build harness. GitHub's Container registry defaults newly published personal-account packages to private. APISIX-configured publisher run [#49138844629](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49138844629) successfully overwrote both tags with images built using `registered_server=APISIX`. It re-ran the source fetch, artifact/provenance checks, runtime-contract checks and standalone startup smoke test; GHCR reported the package private, denied anonymous pulls, and returned the exact images on authenticated pull-back.

| Previous image | Tag | Previous registry digest (superseded) |
|---|---|---|
| Build artifact | `openappsec-agent-build-0.1.0-linux-amd64-generic` | `sha256:7f6d10ec158b6b6313a0b08db31754474b52a6d95c38005b649bb75e5b1ef5c9` |
| Runtime | `openappsec-agent-0.1.0-linux-amd64-generic` | `sha256:7e5e4a68e117a7b329032474fd6e6764ff3c99ef9f6c882ec23a0275cbf92c7b` |

These are pre-`liblzf1` image digests, not the final corrected images. Run the manual publisher after build [#49145416289](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49145416289) to replace both tags and record the new digests.

**No repository Actions access is granted to this public builder.** That avoids granting its forks access to a private package. Instead, the publisher uses a short-lived personal access token (classic) stored only as the `GHCR_TOKEN` Actions secret:

1. Create a classic token with only `read:packages` and `write:packages` scopes. Do not select `repo` or `delete:packages`; use a short expiration.
2. In this repository, open **Settings → Secrets and variables → Actions**, create a repository secret named `GHCR_TOKEN`, and paste the token value directly into GitHub. Do not paste the token into chat, a GitHub issue, or a commit.
3. Run the manual publisher from the canonical repository's `main` branch.
4. Keep the secret only until the authenticated pull-back and follow-up Agent/attachment integration checks are complete; then delete the secret and revoke the classic token.

Before publishing, the workflow starts the standalone Agent in a disposable runner container using the upstream-documented host-IPC baseline. It verifies the watchdog executable and running process, the presence of `liblzf.so.1`, the Agent Cache process, the HTTP Transaction Handler installer's success log, and the running Docker-mode `k8s-log-file-handler.sh` supervisor. It also checks that generated runtime metadata preserves the host-IPC requirement and the experimental status of pairwise IPC. This is a startup smoke test only; it does not prove attachment registration or live HTTP inspection.

The workflow never prints the token, rejects forked repositories and non-main refs, has no `pull_request` trigger, and does not request `packages: write` for the public repository's `GITHUB_TOKEN`.