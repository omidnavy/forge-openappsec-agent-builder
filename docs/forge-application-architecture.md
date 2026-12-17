# Forge application boundary

Forge is the System Atlas Factory reference Containerfile and image tool. Its responsibilities are limited to:

1. Read the source-controlled product references.
2. Create a separate build-context copy with the requested x86-64 CPU profile.
3. Build that generated context into an image with Podman by default or Docker Buildx when selected.
4. Optionally push the image or export and verify an OCI archive.
5. Offer the same generate-and-build operation through an authenticated loopback-only API.

The CLI's primary path is:

```text
source product reference
        |
        v
forge generate --product ID --cpu-profile PROFILE
        |
        v
generated build context
        |
        v
forge image --context DIRECTORY --tag IMAGE
        |
        v
local image | registry push | verified OCI archive
```

Omitting `--product` from `forge generate` creates one generated subdirectory for each valid reference Containerfile. The source `products/` tree remains unchanged.

The local HTTP API exposes only `POST /v1/images`. It validates the request, generates the selected reference beneath a configured workspace, and invokes the chosen image engine. It binds to `127.0.0.1` and requires a bearer token.

Product-specific Containerfiles, pinned source locks, build scripts and runtime inputs remain the source of truth. Forge does not rewrite those files or replace the product references with generated output.

Build planning, dependency DAG orchestration, durable job queues, runtime CPU attestation, deployment and the System Atlas control plane are not Forge application responsibilities. They are intentionally outside this tool's current scope.
