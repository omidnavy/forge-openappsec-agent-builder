# Forge open-appsec Agent builder

This public repository is a minimal, isolated build harness for the open-appsec Agent reference artifact.

It builds from the source commit pinned in `products/openappsec-agent/source.lock`. The Agent is a separate product from the NGINX attachment. This repository contains only the Agent build inputs and its build workflow; it does not contain Forge's private repository history or System Atlas deployment configuration.

## Build

The workflow uses a standard `ubuntu-latest` GitHub-hosted runner, Docker Buildx, and a pinned Debian snapshot. Standard GitHub-hosted runners are free for public repositories.

A push to `main` builds and verifies the build-artifact and runtime images locally on the runner. It does not publish an image or upload publicly accessible build artifacts.

## Product inputs

- Containerfile and build script copied from Forge PR #11.
- Source commit, Debian snapshot, yq release and checksums pinned in `source.lock`.
- Upstream source license: Apache-2.0. Upstream third-party and EULA notices are retained in the generated image artifacts.

## Validation boundary

A successful build validates compilation, the upstream service installer bundles, artifact provenance, runtime filesystem/entrypoint contracts, and image integrity. It does **not** by itself prove Agent/attachment IPC or real HTTP inspection. Those remain separate integration tests against the exact APISIX Runtime and attachment images.

## Registry publication

The first workflow intentionally performs no registry push. A later, separate publication step will target the existing private package `ghcr.io/omidnavy/forge`, after repository package access is explicitly configured. Credentials and registration tokens are not stored in this repository.
