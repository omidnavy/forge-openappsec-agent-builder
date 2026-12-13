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

The normal build workflow does not push images. The separate `.github/workflows/publish-agent.yml` workflow is manual-only and repeats the validated build, publishes the artifact and runtime tags to the existing private package `ghcr.io/omidnavy/forge`, then verifies:

- Anonymous pulls are denied.
- Authenticated pull-back succeeds.
- Pulled image IDs match the images built in the workflow.
- Agent installer files and provenance remain present.

Before running it, the `forge-openappsec-agent-builder` repository must be granted **Write** under the package's **Manage Actions access** settings. Keep that access only while publication and any follow-up authenticated integration tests that need to pull the private images are being performed; then remove the repository's temporary package access. GitHub warns that granting a public repository access to a private package may also let forks access it; this builder deliberately has no `pull_request` build or publication trigger. Review this tradeoff before granting access.

The publisher job runs only from the canonical repository's `main` branch; forked repositories and non-main refs are rejected by an explicit job condition. The workflow has no `pull_request` trigger.

The workflow uses its short-lived `GITHUB_TOKEN`; no personal access token, registration token, API key, or other credential is stored in this repository.
