# Forge application architecture

Status: accepted foundation decisions; implementation is incremental.

## Mission

Forge is the build/compiler and artifact-production engine for System Atlas Factory. It consumes the source-controlled product reference corpus in `products/`, resolves exact product/dependency build identities, generates deterministic CPU-profile-specific build definitions, builds and validates artifacts, and exports signed/hashed metadata suitable for the future Factory Distributions application.

Forge is not the distribution service and does not deploy workloads. Factory Distributions will own publication, channels, retention and delivery. System Atlas will select compatible artifacts and deploy them, including Podman Quadlet definitions.

## Non-negotiable boundaries

- Preserve the existing reference corpus as authoritative build knowledge. Do not replace proven product Containerfiles with generic recipes.
- Product build recipes and declarative metadata are separate: Containerfiles explain how to build; manifests explain what is being built and its compatibility/dependency contract.
- The CLI and HTTP API are interfaces to the same core services. They must not contain separate resolver, generator or builder implementations.
- Resolve dependencies from manifests, never by scraping arbitrary Containerfile text.
- Build only the requested product and its dependency closure. Optional Atlas products and integrations stay optional.
- Do not use `-march=native` for distributable artifacts.
- A successful build is not a successful validation. Preserve per-artifact validation status and evidence.
- Never silently update upstream versions or dependency pins.

## Product and recipe organization

Canonical target layout:

```text
products/<product-id>/
  product.json
  versions/
    <upstream-version>/
      recipe.json
      Containerfile
      source.lock
      build scripts, patches, tests and other complete build context
  README.md
```

`product.json` describes stable product identity, artifact kinds, default pinned upstream version, supported platforms and product-level policy. The version-scoped `recipe.json` describes upstream source/version, recipe revision, build context, toolchains, dependencies, CPU-profile policy, artifact interface and validation requirements. All Forge-owned declarative metadata and schemas use JSON; YAML is not used for Forge manifests. JSON Schema will define and validate the contracts.

The upstream version and Forge recipe revision are distinct. A corrected recipe for the same upstream release increments `recipe_revision`; a new upstream release gets a new version directory. Git history retains previous recipe revisions. Artifact identity includes both values and the resolved dependency/build inputs.

### Migration policy

The existing 23 product directories are valuable, individually validated reference definitions. Do not mass-move or rewrite them as the first step.

1. Inventory each product's complete build context, pinned inputs, build-time/runtime dependencies, artifact output and validation evidence.
2. Add and validate JSON manifests (`product.json` and version-scoped `recipe.json`) against the existing files.
3. Migrate one product at a time into its version directory, preserving every file and checking content hashes and build behavior.
4. Keep a compatibility path for unmigrated legacy products until their migration is complete.
5. Never infer that a product supports a CPU profile merely because another product does.

This allows the versioned structure to become canonical without risking the existing reference corpus.

## Artifact kinds

The core model supports multiple output kinds from the beginning:

- `oci-image`: OCI-compatible image archive, preserving config, layers, entrypoint, environment, labels and runtime metadata.
- `host-bundle`: versioned host-native filesystem bundle (for example, static CrowdSec bouncers).
- `provider`: reusable development/runtime interfaces, which may be delivered as OCI provider images, package bundles or another explicitly declared interface.
- `attachment`: ABI-coupled plugin/module artifacts with explicit host-product compatibility.

An artifact kind is not the same as a dependency role. A product can provide a reusable provider interface; a dependency edge separately declares whether it is needed at build time, runtime, or both.

## CPU profiles and toolchains

CPU profiles are centrally catalogued and versioned in `forge-app/data/cpu-profiles.json`, validated against `forge-app/schemas/cpu-profile.schema.json`. The supported optimization scope is x86-64 consumer and server microarchitectures introduced in 2012 or later. Intel Atom/embedded families, Chinese CPU vendors, 32-bit x86, ARM and pre-2012 microarchitectures are intentionally excluded.

The catalogue separates portable ISA levels from microarchitecture tuning:
- `generic`: conservative x86-64-v1 baseline and fallback for unlisted or unrecognized hardware.
- `x86-64-v2`, `x86-64-v3`, and `x86-64-v4`: portable, cumulative ISA-level profiles.
- Intel: Ivy Bridge, Haswell, Broadwell, Skylake client/server, Cascade Lake, Cannon Lake, Cooper Lake, Ice Lake client/server, Tiger Lake, Rocket Lake, Alder/Raptor/Meteor Lake, Sapphire/Emerald Rapids, Granite Rapids (including D), Arrow Lake, Lunar Lake, Panther/Wildcat Lake, Nova Lake and Diamond Rapids.
- AMD: Piledriver, Steamroller, Excavator and Zen 1 through Zen 6.

Profiles are grouped by compiler target where processor generations share a target feature contract; this is not a SKU-by-SKU catalogue. GCC, Clang and Rust use explicit target mappings. GCC and Clang mappings are checked by compiling tiny C and C++ translation units; Rust mappings are checked with a Rust compile probe. A successful probe proves only that the installed compiler accepts the target flags, not that destination hardware supports the generated instructions. Rust and Clang target availability remains toolchain-version-dependent and must be capability-probed. Capability evidence is scoped to the exact compiler version, profile target identifier and argument list used by the probe. A missing, stale, inconsistent or mapping-mismatched report is `unknown`, never implicit support; unsupported targets fail explicitly rather than silently selecting another target. The current probe report is generated by the public validation workflow and is evidence for that runner/toolchain snapshot, not a permanent property of the profile.

Go uses `GOAMD64` (Go 1.18 or newer), which selects a portable ISA level rather than vendor-specific microarchitecture tuning. CGO C/C++ code must also receive the matching GCC or Clang target flags. Forge must enforce the full profile feature contract, including relevant OS-managed extended-state requirements, before deployment. This is especially important for AVX/AVX-512, AMX, and heterogeneous Intel hybrid CPUs. Compiler acceptance is never a substitute for runtime compatibility validation.

Unknown hardware identifiers passed to the conservative resolver map to `generic`. Explicit profile lookup remains strict, so a misspelled user-selected build profile is an error rather than a silent fallback. No profile uses `-march=native`.

Toolchain target names and feature contracts are grounded in upstream compiler documentation: [GCC x86 options](https://gcc.gnu.org/onlinedocs/gcc/x86-Options.html), [Clang Users Manual](https://clang.llvm.org/docs/UsersManual.html), [Rust `target-cpu` codegen option](https://doc.rust-lang.org/stable/rustc/codegen-options/), and [Go AMD64 minimum requirements](https://go.dev/wiki/MinimumRequirements).

## Dependency resolution and build identity

Each dependency edge declares at least:
- provider product ID;
- exact version or explicit version constraint;
- build/runtime/both role;
- linkage and a structured interface requirement (initially C library name/version/ABI, required headers, library names and SONAMEs);
- CPU compatibility policy (`same-profile` by default, or explicitly declared `generic-baseline`);
- required artifact interface.

The resolver produces a deterministic dependency graph and build plan before executing anything. It detects missing products, version conflicts, cycles, unsupported profile/toolchain combinations and ABI mismatches. Shared providers are built once and reused only when their complete build identity matches. The dependency-graph resolver selects exact pinned versions, emits dependency-first order, deduplicates shared product/version nodes, skips optional edges unless explicitly enabled, and rejects missing/invalid recipes, cycles and conflicting versions. The dry-run planner checks platform support, per-node CPU-profile policy, exact compiler-version/target capability evidence, and deterministic dependency-aware build identities. For every recipe that declares `build_context`, the CLI inspects the actual declared files before planning; the planner requires the resulting context digest and Containerfile hash and includes both in the artifact identity. A changed included file therefore changes that product's identity and propagates through dependent identities. `same-profile` is the default dependency CPU policy; `generic-baseline` must be explicitly declared and requires the provider recipe to declare the generic profile. Dependency edges may declare a structured artifact interface requirement; the planner verifies the provider's declared interface version, ABI, linkage, required headers, library names and SONAMEs. The initial `zlib-shared` 1.4 and `jemalloc` 5.4.0 provider manifests now declare their shared C-library interfaces, including public headers, linker names and SONAMEs. Edges without an interface requirement remain `provisional`; dependency plans with fully matched declared interfaces can be `ready`. The planner itself always returns `executable: false`. An initial BuildKit adapter now accepts only `ready` standalone plans and can prepare a `buildctl` or Docker Buildx OCI-export invocation; `forge build` is dry-run by default and requires explicit `--execute` to run it. Runtime CPU/OS-state compatibility enforcement remains outstanding.

Current build identity includes source pins, recipe revision, manifest and build-context digests, resolved dependency identities, platform, CPU profile, compiler/toolchain versions and rendered build arguments. Executed builds now inspect the selected BuildKit client and workers before starting: Docker CLI/Buildx or buildctl versions, BuildKit worker versions, advertised worker platforms, worker count, and a stable SHA-256 fingerprint of worker settings are recorded in the handoff manifest and resolved artifact identity. Volatile builder names, worker IDs, status and last-activity fields are excluded from the settings fingerprint; secret-like option values and endpoint user-info are redacted before hashing. Inspection does not bootstrap or mutate a builder, and execution fails closed when worker version/configuration evidence is incomplete. Dry-run plans remain builder-independent because no builder has been selected for execution.

## Generation, building and packaging

Each version recipe can declare a `build_context` containing the Containerfile path, context root and explicit included files/directories. The `inspectBuildContext` service calculates a deterministic digest without writing files; the `forge context` command can also create a byte-preserving standalone snapshot. Both reject symlinks and unsafe paths; snapshots preserve file modes and emit per-file SHA-256 hashes plus the same context digest. The source-controlled Containerfile remains authoritative and is never rewritten by generation. Recipes explicitly map profile/toolchain values to declared Containerfile ARGs; the renderer emits a separate deterministic `forge-build-args.json` and refuses undeclared ARGs or unsupported toolchains.

Build execution is delegated to a builder adapter, not implemented as shell logic scattered through the CLI. The local BuildKit adapter supports `buildctl` and Docker Buildx for `oci-image` and `provider` nodes. `forge build` only prepares invocations unless `--execute` is explicitly supplied. Dependency edges declare a safe `build_context` alias; the consuming Containerfile must reference that alias. During execution Forge builds the dependency-first plan, verifies each provider OCI archive and its declared filesystem interface, materializes the verified archive into an OCI layout directory, and passes it to the consumer as a digest-pinned named context (`--oci-layout` / `context:<name>=oci-layout://...` for buildctl, or `--build-context <name>=oci-layout://...@<digest>` for Buildx). The materialized layout is re-hashed before use, and the consumer's resolved artifact identity includes the exact provider manifest and layout digests. Dry-run on a multi-node plan reports the execution sequence because downstream command arguments depend on provider output digests that do not exist until the providers are built. Host bundles and attachments are not supported by this adapter yet. After a successful BuildKit exit, Forge verifies the OCI archive directly from disk: it indexes TAR entry offsets, validates the OCI layout and top-level index, traverses nested OCI indexes and image manifests, and checks every referenced config/layer descriptor's media type, size and SHA-256 digest. Blob hashing is incremental in bounded 1 MiB chunks; only OCI JSON documents are materialized, with a 16 MiB per-document limit. Tar links and special entries are rejected, and GNU long-name metadata is normalized. The verifier checks image OS/architecture against any index platform descriptor, validates rootfs DiffID count and syntax against the layer list, and accepts only recognized OCI layer media types. A separate bounded-memory streaming pass now decompresses uncompressed and gzip layers and recomputes each uncompressed DiffID against the image config; zstd is rejected explicitly until a decoder is available. The public validation workflow builds a real minimal image with Docker Buildx and verifies both its OCI archive and the exported layer DiffIDs, in addition to synthetic fixtures. A third streaming pass parses each decompressed layer TAR without retaining file payloads, indexes regular files/directories/symlinks/hardlinks, applies OCI whiteouts and opaque whiteouts, and builds a merged rootfs path index with file/directory replacement semantics. Safe in-root absolute and relative symlinks and hardlink chains can be resolved; path traversal, escaping symlinks, dangling links and cycles are rejected. `inspectOciRootfsFile()` can evaluate required paths, headers and SONAMEs against that merged index and requires each to resolve to a regular file. The BuildKit adapter now propagates `artifact.interfaces.provides` from the planned node and automatically checks every declared public header and library SONAME after export; a missing file rejects the artifact, and the rootfs report is returned as build evidence. Provider interface declarations are also included in the build identity. This is presence evidence only, not ABI or runtime behavior proof. zstd layer inspection remains unsupported. Product-specific runtime validation, runtime CPU compatibility, signatures and provenance remain separate. Builder version/settings capture, bounded job concurrency and resumable queue replay remain implemented boundaries; streaming log transport is still future work. Bounded structured job-progress events are recorded in durable job history.

OCI products are exported as OCI image archives, not rootfs-only tarballs. Export metadata must preserve the image config and digest. Host bundles and provider/attachment outputs use their declared packaging contracts.

## Factory Distributions handoff

Forge exports immutable artifacts plus machine-readable manifests containing product/version/recipe revision, dependency identities, platform, CPU compatibility, image or bundle digest, validation status, source provenance and checksums.

Quadlet definitions describe deployment, not image construction. Forge may emit validated Quadlet templates or deployment metadata as an optional companion output, but Factory Distributions owns release channels and publication of images plus Quadlet definitions. System Atlas retrieves the selected distribution and deploys it through Podman.

## Application structure

The Node.js application is organized around a core library:

- catalogue and manifest loading/validation;
- product/version resolution;
- CPU profile catalogue and compiler adapters;
- dependency graph and build planner;
- deterministic Containerfile renderer;
- builder adapters and job orchestration;
- artifact validators, exporters and provenance;
- CLI interface;
- HTTP API interface.

The CLI and API call the same core services. The API is authenticated and must never expose arbitrary host commands or arbitrary build contexts. Only approved catalogue products and validated inputs may be built.

## Delivery sequence

1. Application foundation: Node.js CLI, test harness, repository/product discovery.
2. Manifest contracts and catalogue: schemas, migration tooling, initial product metadata.
3. CPU profile catalogue and compiler adapters, with executable compiler capability probes and version/mapping-scoped capability assessment.
4. Dependency resolver and compatibility-aware dry-run build planner (implemented; initial C-library interface contract is checked, broader artifact/ABI contracts remain outstanding).
5. Deterministic build-context snapshots and hashes, plus profile-aware Containerfile argument rendering (implemented with tests).
6. Local BuildKit/buildx adapter with digest-pinned OCI dependency artifact handoff (implemented for OCI/provider graphs); bounded FIFO scheduling, BuildKit client cancellation, dependency-aware DAG execution, CLI job inspection, same-host Linux interrupted-job reconciliation, bounded structured progress events, and the authenticated loopback job API for inspection and same-host cancellation requests are integrated. Buildah, durable queue replay, API build submission and streaming logs remain.
7. Artifact validation, OCI/host-bundle export, checksums and provenance.
8. Broader HTTP API operations over the same core services, including validated build submission and lifecycle controls.
9. Product-by-product migration and validation of the complete catalogue.

The current `forge build` command is an initial local execution path, not a production build pipeline: broader artifact inspection and product validation, signed provenance, runtime compatibility enforcement and full artifact-kind support must land before production use.


The scheduler and dependency-aware DAG executor are integrated into `forge build --execute`. The `forge jobs list` and `forge jobs show` commands inspect durable job records and bounded event history in text or JSON form. `forge jobs cancel` writes an exclusive local cancellation request; only the scheduler holding the matching writer lock processes it and aborts its isolated BuildKit client. Restart reconciliation is available through `forge jobs recover`. The authenticated loopback job HTTP API exposes validated dry-run planning, job listing/details, and a POST cancellation request routed through the same local writer-lock mechanism. Build submission, durable queue replay, remote/multi-host coordination, and streaming log transport remain outstanding.


### Dependency-aware scheduler integration

The forge build execution path now drives the file-backed scheduler through a dependency-aware DAG executor. Every selected product/version becomes one persisted job. The DAG layer submits only nodes whose dependencies have completed successfully and produced verified OCI layouts; independent providers are submitted concurrently up to the configured 1–64 concurrency bound. The default concurrency is one. The consumer still receives providers through digest-pinned named contexts, and its resolved identity includes actual dependency manifest and layout digests.

The CLI exposes --concurrency N and optional --job-store DIRECTORY for explicit execution. By default, job records live under the selected output directory. Successful job records retain only allowlisted artifact digest/kind fields; paths and execution details remain in the returned process result, not the durable record. A failed graph node is recorded as failed, while other active/queued nodes are cancelled and awaited before the original error is returned.

This integration includes process-restart reconciliation, local cross-process writer/recovery locking, and separate-process cancellation requests; it does not add durable queue replay or an HTTP job API. Read-only job inspection is available through the CLI. The DAG executor requires a fresh output directory for each artifact identity because artifact creation continues to refuse overwriting existing files.


### Safe abandoned-job reconciliation

A scheduler holds a same-host exclusive writer lock for the lifetime of its build session. The lock records its hostname, PID, Linux PID-namespace identity and kernel boot ID. The explicit \`forge jobs recover --store DIRECTORY\` command acquires a separate recovery gate, refuses a live or remote writer, and removes a stale writer lock only when hostname, PID namespace and boot ID all match. It then transitions queued/preparing/running/verifying/cancelling records to terminal \`interrupted\` with stable \`FORGE_PROCESS_RESTARTED\` evidence. Completed terminal records are preserved. Recovery is deliberately reconciliation, not resumption: no BuildKit callback, plan, credentials, environment or partial OCI archive is trusted after restart. Resubmit with a fresh output directory.

This protects scheduler and recovery CLI writers using the same local store. Missing, mismatched or unreadable PID-namespace/boot identity evidence fails closed; old-format locks and stale-lock recovery on non-Linux systems are not automatically cleared. It does not support shared multi-host/network-filesystem stores, cross-host PID liveness, durable queue replay, or resuming partial BuildKit work. A stale recovery-gate lock after an abrupt recovery-process termination must be checked and removed manually only after confirming its PID, hostname, PID namespace and boot ID identify an exited process in the same scope.


### Local cross-process job cancellation

A client may run \`forge jobs cancel --store DIRECTORY --id JOB_ID\` while a local build session is active. The command does not mutate the job record or signal a process. It creates an exclusive, bounded cancellation-request file after verifying that the writer lock belongs to a live process on the same host, PID namespace and kernel boot session. The scheduler owning that lock polls requests and routes them through its normal cancellation path: queued jobs become cancelled; running jobs move to cancelling, and their runner receives an AbortSignal. The BuildKit adapter terminates only its isolated client process group and never the shared daemon. Requests are cleared after handling; requests for terminal or verifying jobs are discarded. Cancellation is unavailable without an active matching writer and does not support remote or multi-host stores.


### Bounded structured job progress

The scheduler passes a progress reporter to each active runner. The build executor records start/completion events for context snapshotting, BuildKit invocation, verified artifact output and artifact-manifest creation. Progress records are serialized with the job's normal atomic update lock, accepted only while the job remains running, and stored as a bounded timeline of at most 16 events including the original creation event. Progress payloads are allowlisted stage identifiers and fixed actions only; raw logs, free-form messages, credentials, environment variables and process output are never persisted. The CLI's \`forge jobs show\` text and JSON views expose this timeline. Streaming log transport and remote event delivery remain future work.


### Authenticated local job HTTP API

The authenticated HTTP API uses the existing catalogue, context inspector, build planner and file-backed job store. It exposes POST /v1/plans for a validated dry-run plan, GET /v1/jobs plus GET /v1/jobs/{id} for job inspection, and a body-free POST to /v1/jobs/{id}/cancel for the same exclusive cancellation request as the CLI. Plan requests contain only catalogue identifiers and structured compiler evidence (never file paths or commands), are capped at 1 MiB, and return a plan marked non-executable; the endpoint does not invoke BuildKit. Job listing is paginated with a default page size of 50 and a hard maximum of 100 records per response; detail responses include only the validated job record and bounded event timeline.

The server requires FORGE_API_TOKEN with at least 32 URL-safe characters. Authentication uses a SHA-256 token digest and constant-time digest comparison; the token is not accepted on the command line, returned by the API, logged, or persisted. The server binds exclusively to IPv4 loopback (127.0.0.1), does not provide a host override, does not enable CORS, and marks responses Cache-Control: no-store. Unsupported methods are rejected and responses never include arbitrary exception text. Cancellation is routed through the existing same-host writer lock and request-file protocol; the API does not edit job records or signal processes. The plan route validates JSON shape, compiler report structure, toolchain language checks, catalogue IDs and profile IDs, and does not accept paths, commands or arbitrary context bytes. Build submission, remote cancellation, host commands and process-log streaming remain unsupported.

