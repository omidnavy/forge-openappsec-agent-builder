# Forge open-appsec Agent builder

This public repository is a minimal, isolated build harness for the open-appsec Agent reference artifact.

It builds from the source commit pinned in `products/openappsec-agent/source.lock`. The Agent is a separate product from the NGINX attachment. This repository contains only the Agent build inputs and its build workflow; it does not contain Forge's private repository history or System Atlas deployment configuration.

## Build

The workflow uses a standard `ubuntu-latest` GitHub-hosted runner, Docker Buildx, and a pinned Debian snapshot. Standard GitHub-hosted runners are free for public repositories.

A push to `main` builds and verifies the build-artifact and runtime images locally on the runner. It does not publish an image or upload publicly accessible build artifacts.

## Product inputs

- The Containerfile and `source.lock` are copied from Forge PR #11.
- The build script keeps the GraphQL generated-header include workaround and stages generated Bison support headers in the disposable source checkout.
- It also applies one narrowly scoped, deterministic CMake install-rule correction for the pinned upstream `nginx_conf_collector` target. The exact patch is retained in the development artifact and its SHA-256 is recorded in generated metadata.
- The upstream source commit, Debian package snapshot, yq release and checksums are pinned in `source.lock`.
- Upstream source license: Apache-2.0. Upstream third-party and EULA notices are retained in the generated image artifacts.

## Validation boundary

A successful build validates compilation, the upstream service installer bundles, artifact provenance, runtime filesystem/entrypoint contracts, and image integrity. The upstream C++ project's test suite is not claimed as run by this initial workflow.

A successful image build does **not** by itself prove Agent/attachment IPC or real HTTP inspection. Those remain separate integration tests against the exact APISIX Runtime and attachment images.

## Private GHCR publication

The normal build workflow does not push images. The separate `.github/workflows/publish-agent.yml` workflow is manual-only and rebuilds and validates the artifact and runtime images before publishing them to the dedicated private package `ghcr.io/omidnavy/forge-openappsec-agent`:

- `openappsec-agent-build-0.1.0-linux-amd64-generic`
- `openappsec-agent-0.1.0-linux-amd64-generic`

Both images carry `org.opencontainers.image.source=https://github.com/omidnavy/forge`. That links the package to the **private Forge repository**, not this public build harness. GitHub's Container registry defaults newly published personal-account packages to private. The workflow checks the package visibility after pushing and separately confirms anonymous pulls are denied.

**No repository Actions access is granted to this public builder.** That avoids granting its forks access to a private package. Instead, the publisher uses a short-lived personal access token (classic) stored only as the `GHCR_TOKEN` Actions secret:

1. Create a classic token with only `read:packages` and `write:packages` scopes. Do not select `repo` or `delete:packages`; use a short expiration.
2. In this repository, open **Settings → Secrets and variables → Actions**, create a repository secret named `GHCR_TOKEN`, and paste the token value directly into GitHub. Do not paste the token into chat, a GitHub issue, or a commit.
3. Run the manual publisher from the canonical repository's `main` branch.
4. Keep the secret only until the authenticated pull-back and follow-up Agent/attachment integration checks are complete; then delete the secret and revoke the classic token.

Before publishing, the workflow also starts the standalone Agent in a disposable runner container using the upstream-documented host-IPC baseline. It verifies the watchdog startup marker, the HTTP Transaction Handler installer's success log, and the handler process. This is a startup smoke test only; it does not prove attachment registration or live HTTP inspection.

The workflow never prints the token, rejects forked repositories and non-main refs, has no `pull_request` trigger, and does not request `packages: write` for the public repository's `GITHUB_TOKEN`.