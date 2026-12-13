# Forge open-appsec Agent builder

This public repository is a minimal, isolated build harness for the open-appsec Agent reference artifact.

It builds from the source commit pinned in `products/openappsec-agent/source.lock`. The Agent is a separate product from the NGINX attachment. This repository contains only the Agent build inputs and its build workflow; it does not contain Forge's private repository history or System Atlas deployment configuration.

## Build

The workflow uses a standard `ubuntu-latest` GitHub-hosted runner, Docker Buildx, and a pinned Debian snapshot. Standard GitHub-hosted runners are free for public repositories.

A push to `main` builds and verifies the build-artifact and runtime images locally on the runner. It does not publish an image or upload publicly accessible build artifacts.

## Product inputs

- This Agent product targets APISIX and sets `registered_server=APISIX`, matching the official upstream APISIX Compose deployment. Generic NGINX is a different registration target.
- The first published image pair used `registered_server=nginx`; it is a historical generic-NGINX build, not the APISIX integration candidate. The APISIX-configured rebuild and publication must supersede those tags before deployment or integration testing.

- The Containerfile and `source.lock` are copied from Forge PR #11.
- The build script keeps the GraphQL generated-header include workaround and stages generated Bison support headers in the disposable source checkout.
- It also applies one narrowly scoped, deterministic CMake install-rule correction for the pinned upstream `nginx_conf_collector` target. The exact patch is retained in the development artifact and its SHA-256 is recorded in generated metadata.
- The upstream source commit, Debian package snapshot, yq release and checksums are pinned in `source.lock`.
- Upstream source license: Apache-2.0. Upstream third-party and EULA notices are retained in the generated image artifacts.

## Validation boundary

Historical generic-NGINX build [#49132347849](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49132347849) validated compilation, all four upstream service installer bundles, artifact provenance/checksums, runtime filesystem/entrypoint contracts, and standalone Agent startup. The smoke test confirmed the watchdog process, completed HTTP Transaction Handler install, and running Docker-mode `k8s-log-file-handler.sh` supervisor. Its `registered_server=nginx` setting was not the correct APISIX target; this evidence does not validate the APISIX-configured Agent. The APISIX build must rerun the same gates with `registered_server=APISIX`. The upstream C++ project's test suite is not claimed as run.

## APISIX traffic integration

After a successful APISIX-configured Agent rebuild and private publication, run the manual workflow `.github/workflows/agent-apisix-integration.yml` from `main`.

It pulls the exact private Forge artifacts for APISIX Runtime 1.4.3, APISIX 3.21.0 and open-appsec NGINX Attachment 0.1.0, plus the APISIX-configured Agent artifact/runtime pair. It assembles a disposable gateway image, loads the attachment through APISIX's main-configuration snippet, and starts the Agent and gateway using the upstream-documented host-IPC baseline.

The test mounts the pinned upstream local policy into `/ext/appsec`, applies it in a disposable environment, verifies a benign request reaches the backend, then verifies a test-only oversized request is blocked. It uploads logs, shared-memory listings and process diagnostics when the run finishes. No production service or policy is changed.

This workflow is manual-only and has read-only repository/package use; it does not push or modify any image. It validates the upstream host-IPC path only. The experimental private pairwise-IPC candidate remains unsupported until tested separately.

## Private GHCR publication

The normal build workflow does not push images. The separate `.github/workflows/publish-agent.yml` workflow is manual-only and rebuilds and validates the artifact and runtime images before publishing them to the dedicated private package `ghcr.io/omidnavy/forge-openappsec-agent`:

- `openappsec-agent-build-0.1.0-linux-amd64-generic`
- `openappsec-agent-0.1.0-linux-amd64-generic`

Both images carry `org.opencontainers.image.source=https://github.com/omidnavy/forge`. That links the package to the **private Forge repository**, not this public build harness. GitHub's Container registry defaults newly published personal-account packages to private. The first publication [#49133902325](https://github.com/omidnavy/forge-openappsec-agent-builder/actions/runs/49133902325) successfully verified private visibility, anonymous-pull denial, and authenticated pull-back for both tags. Those images carry the generic-NGINX `registered_server=nginx` setting and are not the APISIX-targeted Agent. They will be superseded in the same dedicated private package by a rebuild using `registered_server=APISIX`; the previous digests are retained only as historical evidence.

**No repository Actions access is granted to this public builder.** That avoids granting its forks access to a private package. Instead, the publisher uses a short-lived personal access token (classic) stored only as the `GHCR_TOKEN` Actions secret:

1. Create a classic token with only `read:packages` and `write:packages` scopes. Do not select `repo` or `delete:packages`; use a short expiration.
2. In this repository, open **Settings → Secrets and variables → Actions**, create a repository secret named `GHCR_TOKEN`, and paste the token value directly into GitHub. Do not paste the token into chat, a GitHub issue, or a commit.
3. Run the manual publisher from the canonical repository's `main` branch.
4. Keep the secret only until the authenticated pull-back and follow-up Agent/attachment integration checks are complete; then delete the secret and revoke the classic token.

Before publishing, the workflow starts the standalone Agent in a disposable runner container using the upstream-documented host-IPC baseline. It verifies the watchdog executable and running process, the HTTP Transaction Handler installer's success log, and the running Docker-mode `k8s-log-file-handler.sh` supervisor. This is a startup smoke test only; it does not prove attachment registration or live HTTP inspection.

The workflow never prints the token, rejects forked repositories and non-main refs, has no `pull_request` trigger, and does not request `packages: write` for the public repository's `GITHUB_TOKEN`.