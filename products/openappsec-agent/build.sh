#!/usr/bin/env bash
set -Eeuo pipefail

LOCK=/usr/share/forge/source.lock
WORK=/tmp/forge-openappsec-agent
SOURCE="$WORK/source"
BUILD="$WORK/build"
INSTALL_PREFIX="$WORK/install"
IMAGE_ROOT=/opt/forge/agent-image-rootfs
ARTIFACT_ROOT=/opt/forge/artifacts/runtime
DEVELOPMENT_ROOT=/opt/forge/artifacts/development
LICENSE_ROOT=/opt/forge/licenses/openappsec-agent
JOBS=${BUILD_JOBS:-4}
CPU_TARGET=${CPU_TARGET:-generic}

log() { printf '[forge-openappsec-agent] %s\n' "$*"; }
die() { printf '[forge-openappsec-agent] ERROR: %s\n' "$*" >&2; exit 1; }
field() { jq -er "$1" "$LOCK"; }

case "$CPU_TARGET" in
    generic) cpu_flags="-march=x86-64 -mtune=generic" ;;
    *) die "Unsupported CPU_TARGET: $CPU_TARGET" ;;
esac
case "$JOBS" in ''|*[!0-9]*) die "BUILD_JOBS must be a positive integer" ;; esac
test "$JOBS" -gt 0

SOURCE_REPO="$(field '.source.repository')"
SOURCE_COMMIT="$(field '.source.commit')"
EXPECTED_BUILDER="$(field '.build.builderImage')"
EXPECTED_SNAPSHOT="$(field '.build.debianSnapshot')"
UPSTREAM_IPC_MODE="$(field '.runtime.ipc.upstreamDocumentedMode')"
YQ_URL="$(field '.build.yq.url')"
YQ_SHA256="$(field '.build.yq.sha256')"
YQ_VERSION="$(field '.build.yq.version')"
YQ_LICENSE_URL="$(field '.build.yq.licenseUrl')"
YQ_LICENSE_SHA256="$(field '.build.yq.licenseSha256')"

[ "${BUILD_BASE_IMAGE:-}" = "$EXPECTED_BUILDER" ] || die "Builder image differs from source.lock"
[ "${DEBIAN_SNAPSHOT:-}" = "$EXPECTED_SNAPSHOT" ] || die "Debian package snapshot differs from source.lock"
printf '%s' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$'
printf '%s' "$YQ_SHA256" | grep -Eq '^[0-9a-f]{64}$'

mkdir -p "$WORK" "$INSTALL_PREFIX" "$IMAGE_ROOT/nano-service-installers" \
         "$ARTIFACT_ROOT" "$DEVELOPMENT_ROOT" "$LICENSE_ROOT"

log "Fetching the pinned open-appsec source commit $SOURCE_COMMIT"
git init --quiet "$SOURCE"
git -C "$SOURCE" remote add origin "$SOURCE_REPO"
git -C "$SOURCE" fetch --quiet --depth=1 origin "$SOURCE_COMMIT"
git -C "$SOURCE" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$SOURCE" rev-parse HEAD)" = "$SOURCE_COMMIT"
test -s "$SOURCE/CMakeLists.txt"
test -s "$SOURCE/LICENSE"
if [ -f "$SOURCE/.gitmodules" ]; then
    git -C "$SOURCE" submodule update --init --recursive
fi

log "Applying a narrowly scoped upstream CMake install-rule correction"
COLLECTOR_INSTALL_PATCH_SHA256="$(python3 - "$SOURCE/components/utils/utilities/nginx_conf_collector/CMakeLists.txt" "$DEVELOPMENT_ROOT/openappsec-agent-source-fixes.patch" <<'PY'
import difflib
import hashlib
import pathlib
import sys

source_path = pathlib.Path(sys.argv[1])
patch_path = pathlib.Path(sys.argv[2])
original = source_path.read_text(encoding="utf-8")
old = "install(PROGRAMS ${EXECUTABLE_NAME} DESTINATION central_nginx_manager/bin RENAME cp-nano-nginx-conf-collector)"
new = 'install(PROGRAMS "$<TARGET_FILE:${EXECUTABLE_NAME}>" DESTINATION central_nginx_manager/bin RENAME cp-nano-nginx-conf-collector)'

if original.count(old) != 1:
    raise SystemExit(
        "Pinned upstream nginx_conf_collector CMake install rule did not match exactly once; refusing an ambiguous patch"
    )

updated = original.replace(old, new, 1)
patch = "".join(
    difflib.unified_diff(
        original.splitlines(keepends=True),
        updated.splitlines(keepends=True),
        fromfile="a/components/utils/utilities/nginx_conf_collector/CMakeLists.txt",
        tofile="b/components/utils/utilities/nginx_conf_collector/CMakeLists.txt",
    )
)
if not patch:
    raise SystemExit("Expected upstream install-rule patch was empty")

source_path.write_text(updated, encoding="utf-8")
patch_path.write_text(patch, encoding="utf-8")
print(hashlib.sha256(patch.encode("utf-8")).hexdigest())
PY
)"
test "${#COLLECTOR_INSTALL_PATCH_SHA256}" -eq 64
case "$COLLECTOR_INSTALL_PATCH_SHA256" in
    *[!0-9a-f]*|'') die "Invalid upstream patch SHA-256" ;;
esac

yq_binary="$WORK/yq_linux_amd64"
curl --fail --location --retry 3 --output "$yq_binary" "$YQ_URL"
printf '%s  %s\n' "$YQ_SHA256" "$yq_binary" | sha256sum --check --strict
install -m 0755 "$yq_binary" /usr/local/bin/yq
yq --version | grep -F "$YQ_VERSION"

log "Configuring the upstream CMake project for a generic x86-64 target"
native_flags="$cpu_flags -O2 -fPIC -Wall -Wno-terminate"
# The upstream GraphQL parser generates Ast.h under CMAKE_BINARY_DIR/external/graphqlparser,
# but WAAP consumers include it as graphqlparser/Ast.h. Generate that provider first and
# expose CMAKE_BINARY_DIR/external as an explicit build-only include root.
cmake -S "$SOURCE" -B "$BUILD" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$INSTALL_PREFIX" \
    -DCMAKE_CXX_FLAGS="$native_flags -I$BUILD/external -I$BUILD/external/graphqlparser -I$SOURCE/external/graphqlparser" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON

log "Generating the pinned upstream GraphQL parser headers"
cmake --build "$BUILD" --target graphqlparser --parallel "$JOBS"
test -s "$BUILD/external/graphqlparser/Ast.h"
test -s "$BUILD/external/graphqlparser/AstVisitor.h"
test -s "$BUILD/external/graphqlparser/location.hh"
test -s "$BUILD/external/graphqlparser/position.hh"
test -s "$BUILD/external/graphqlparser/stack.hh"
test -s "$BUILD/external/graphqlparser/c/GraphQLAst.h"

# Upstream's AstNode.h uses a quoted include for location.hh. Some consumers
# compile that header via the source-tree include path and do not inherit the
# GraphQL parser target's generated include directory. Stage Bison's generated
# support headers beside the vendored header in this disposable source clone.
for header in location.hh position.hh stack.hh; do
    install -m 0644 "$BUILD/external/graphqlparser/$header" "$SOURCE/external/graphqlparser/$header"
done

log "Building the Agent, HTTP Transaction Handler, Attachment Registration Manager and Cache"
cmake --build "$BUILD" --parallel "$JOBS"
cmake --install "$BUILD"

log "Generating the upstream self-extracting service installation packages"
cmake --build "$BUILD" --target package --parallel "$JOBS"

required_packages=(
    install-cp-nano-agent.sh
    install-cp-nano-service-http-transaction-handler.sh
    install-cp-nano-attachment-registration-manager.sh
    install-cp-nano-agent-cache.sh
)
for package in "${required_packages[@]}"; do
    bundle="$INSTALL_PREFIX/$package"
    test -s "$bundle" || die "Required upstream installer package was not generated: $package"
    # gen_package() emits Makeself self-extracting archives; validate the
    # shell launcher, not the binary archive payload appended to the script.
    IFS= read -r bundle_shebang < "$bundle"
    [[ "$bundle_shebang" == "#!/bin/sh" || "$bundle_shebang" == "#!/bin/bash" ]] || die "Unexpected installer bundle launcher: $package"
done

UPSTREAM_DOCKER="$SOURCE/build_system/docker"
test -s "$UPSTREAM_DOCKER/entry.sh"
test -f "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json"
bash -n "$UPSTREAM_DOCKER/entry.sh"

source_scripts=(
    nodes/orchestration/package/orchestration_package.sh
    nodes/http_transaction_handler/package/install-http-transaction-handler.sh
    nodes/attachment_registration_manager/package/install-attachment-registration-manager.sh
    nodes/agent_cache/package/install-cp-nano-agent-cache.sh
)
for source_script in "${source_scripts[@]}"; do
    test -s "$SOURCE/$source_script" || die "Required upstream service installer source is missing: $source_script"
    bash -n "$SOURCE/$source_script"
done

log "Assembling the independent Agent runtime image filesystem"
install -m 0755 "$UPSTREAM_DOCKER/entry.sh" "$IMAGE_ROOT/entry.sh"
ln -sfn /entry.sh "$IMAGE_ROOT/cp-nano-agent"
for package in "${required_packages[@]}"; do
    install -m 0755 "$INSTALL_PREFIX/$package" "$IMAGE_ROOT/nano-service-installers/$package"
done
install -m 0644 "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json" "$IMAGE_ROOT/self_managed_openappsec_manifest.json"

for package in "${required_packages[@]}"; do
    test -s "$IMAGE_ROOT/nano-service-installers/$package" || die "Installer missing from runtime image: $package"
done

# The upstream entrypoint defaults to the standalone/hybrid local mode when
# passed --standalone. No cloud registration token is generated or embedded.
! grep -R -E 'AGENT_TOKEN=[^[:space:]]+|--token[[:space:]]+[A-Za-z0-9_-]{20,}' "$IMAGE_ROOT" \
    && log "No Agent registration token was embedded"

log "Collecting the upstream and bundled utility license notices"
install -m 0644 "$SOURCE/LICENSE" "$LICENSE_ROOT/LICENSE"
install -m 0644 "$SOURCE/nodes/orchestration/package/EULA.txt" "$LICENSE_ROOT/EULA.txt"
install -m 0644 "$SOURCE/nodes/orchestration/package/Licenses-for-Third-Party-Components.txt" \
    "$LICENSE_ROOT/Licenses-for-Third-Party-Components.txt"
yq_license="$WORK/yq-MIT-LICENSE"
curl --fail --location --retry 3 --output "$yq_license" "$YQ_LICENSE_URL"
printf '%s  %s\n' "$YQ_LICENSE_SHA256" "$yq_license" | sha256sum --check --strict
install -m 0644 "$yq_license" "$LICENSE_ROOT/yq-MIT-LICENSE"

cp "$LOCK" "$DEVELOPMENT_ROOT/source.lock"
git -C "$SOURCE" show -s --format='%H%n%aI%n%s' HEAD > "$DEVELOPMENT_ROOT/source-commit.txt"
printf '%s\n' "$YQ_VERSION" > "$DEVELOPMENT_ROOT/yq-version.txt"
printf '%s\n' "$native_flags" > "$DEVELOPMENT_ROOT/cxx-flags.txt"
printf '%s\n' "CMAKE_BINARY_DIR/external" "CMAKE_BINARY_DIR/external/graphqlparser" "SOURCE_ROOT/external/graphqlparser" "generated-Bison-support-headers-staged-in-source-clone" > "$DEVELOPMENT_ROOT/generated-include-root.txt"
printf '%s\n' \
    "install-cp-nano-agent.sh" \
    "install-cp-nano-service-http-transaction-handler.sh" \
    "install-cp-nano-attachment-registration-manager.sh" \
    "install-cp-nano-agent-cache.sh" \
    > "$DEVELOPMENT_ROOT/required-service-packages.txt"

cat > /opt/forge/metadata.json <<META
{
  "schemaVersion": 1,
  "product": "openappsec-agent",
  "version": "0.1.0",
  "source": {
    "repository": "$SOURCE_REPO",
    "commit": "$SOURCE_COMMIT",
    "upstreamBuildVersion": "private",
    "license": "Apache-2.0"
  },
  "target": {
    "platform": "linux/amd64",
    "cpuTarget": "$CPU_TARGET",
    "architecture": "amd64"
  },
  "build": {
    "sourcePatches": [
      {
        "file": "components/utils/utilities/nginx_conf_collector/CMakeLists.txt",
        "sha256": "$COLLECTOR_INSTALL_PATCH_SHA256",
        "reason": "Resolve the built nginx_conf_collector_bin target when installing the renamed central manager helper."
      }
    ],
    "builderImage": "$EXPECTED_BUILDER",
    "debianSnapshot": "$EXPECTED_SNAPSHOT",
    "buildSystem": "CMake",
    "cxxFlags": "$native_flags",
    "generatedHeaderIncludeRoots": ["CMAKE_BINARY_DIR/external", "CMAKE_BINARY_DIR/external/graphqlparser", "SOURCE_ROOT/external/graphqlparser"],
    "generatedBisonSupportHeadersStagedInSourceClone": true,
    "yqVersion": "$YQ_VERSION",
    "testsRun": false,
    "packageGenerationPassed": true,
    "servicePackages": [
      "install-cp-nano-agent.sh",
      "install-cp-nano-service-http-transaction-handler.sh",
      "install-cp-nano-attachment-registration-manager.sh",
      "install-cp-nano-agent-cache.sh"
    ]
  },
  "runtime": {
    "baseImage": "$EXPECTED_BUILDER",
    "entrypoint": "/cp-nano-agent",
    "defaultArguments": ["--standalone"],
    "containerUser": "0:0",
    "registeredServer": "nginx",
    "writablePaths": [
      "/etc/cp/conf",
      "/etc/cp/data",
      "/var/log/nano_agent",
      "/tmp",
      "/var/tmp"
    ],
    "ipc": {
      "upstreamDocumentedMode": "$UPSTREAM_IPC_MODE",
      "forgeTargetMode": "private-container-pair",
      "gatewayJoinsAgentNamespace": true,
      "hostIpcRequired": false,
      "validation": "pending exact APISIX Runtime and attachment integration test"
    },
    "agentTokenEmbedded": false,
    "advancedModelIncluded": false,
    "crowdsecAuxEnabledByDefault": false
  },
  "integration": {
    "attachmentProduct": "openappsec-nginx-attachment",
    "attachmentVersion": "0.1.0",
    "gatewayRuntimeProduct": "apisix-runtime",
    "gatewayRuntimeVersion": "1.4.3",
    "nginxCoreVersion": "1.31.9",
    "tests": []
  },
  "artifactInterfaces": {
    "runtime": "/opt/forge/artifacts/runtime",
    "development": "/opt/forge/artifacts/development"
  }
}
META

cp "$LOCK" /opt/forge/source.lock
cat > "$DEVELOPMENT_ROOT/README.txt" <<'NOTE'
The runtime image preserves upstream open-appsec Nano service installers.
At startup, /cp-nano-agent --standalone installs orchestration, HTTP Transaction
Handler, Attachment Registration Manager and Agent Cache. The Agent expects
registered_server=nginx and must share an IPC namespace with its protected
NGINX attachment. No cloud registration token or advanced model is included.

The development artifact includes openappsec-agent-source-fixes.patch. It corrects
one pinned upstream CMake install(PROGRAMS) rule to resolve the already-built
nginx_conf_collector_bin target while preserving its intended installed name.
NOTE

cp -a "$IMAGE_ROOT/." "$ARTIFACT_ROOT/"
(
    cd /opt/forge/artifacts
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS
    sha256sum --check --strict SHA256SUMS
)
log "open-appsec Agent source build and upstream package generation passed"


log "Installing the checksum-pinned mikefarah/yq utility required by upstream packaging"
yq_binary="$WORK/yq_linux_amd64"
curl --fail --location --retry 3 --output "$yq_binary" "$YQ_URL"
printf '%s  %s\n' "$YQ_SHA256" "$yq_binary" | sha256sum --check --strict
install -m 0755 "$yq_binary" /usr/local/bin/yq
yq --version | grep -F "$YQ_VERSION"

log "Configuring the upstream CMake project for a generic x86-64 target"
native_flags="$cpu_flags -O2 -fPIC -Wall -Wno-terminate"
# The upstream GraphQL parser generates Ast.h under CMAKE_BINARY_DIR/external/graphqlparser,
# but WAAP consumers include it as graphqlparser/Ast.h. Generate that provider first and
# expose CMAKE_BINARY_DIR/external as an explicit build-only include root.
cmake -S "$SOURCE" -B "$BUILD" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$INSTALL_PREFIX" \
    -DCMAKE_CXX_FLAGS="$native_flags -I$BUILD/external -I$BUILD/external/graphqlparser -I$SOURCE/external/graphqlparser" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON

log "Generating the pinned upstream GraphQL parser headers"
cmake --build "$BUILD" --target graphqlparser --parallel "$JOBS"
test -s "$BUILD/external/graphqlparser/Ast.h"
test -s "$BUILD/external/graphqlparser/AstVisitor.h"
test -s "$BUILD/external/graphqlparser/location.hh"
test -s "$BUILD/external/graphqlparser/position.hh"
test -s "$BUILD/external/graphqlparser/stack.hh"
test -s "$BUILD/external/graphqlparser/c/GraphQLAst.h"

# Upstream's AstNode.h uses a quoted include for location.hh. Some consumers
# compile that header via the source-tree include path and do not inherit the
# GraphQL parser target's generated include directory. Stage Bison's generated
# support headers beside the vendored header in this disposable source clone.
for header in location.hh position.hh stack.hh; do
    install -m 0644 "$BUILD/external/graphqlparser/$header" "$SOURCE/external/graphqlparser/$header"
done

log "Building the Agent, HTTP Transaction Handler, Attachment Registration Manager and Cache"
cmake --build "$BUILD" --parallel "$JOBS"
cmake --install "$BUILD"

log "Generating the upstream self-extracting service installation packages"
cmake --build "$BUILD" --target package --parallel "$JOBS"

required_packages=(
    install-cp-nano-agent.sh
    install-cp-nano-service-http-transaction-handler.sh
    install-cp-nano-attachment-registration-manager.sh
    install-cp-nano-agent-cache.sh
)
for package in "${required_packages[@]}"; do
    bundle="$INSTALL_PREFIX/$package"
    test -s "$bundle" || die "Required upstream installer package was not generated: $package"
    # gen_package() emits Makeself self-extracting archives; validate the
    # shell launcher, not the binary archive payload appended to the script.
    IFS= read -r bundle_shebang < "$bundle"
    [[ "$bundle_shebang" == "#!/bin/sh" || "$bundle_shebang" == "#!/bin/bash" ]] || die "Unexpected installer bundle launcher: $package"
done

UPSTREAM_DOCKER="$SOURCE/build_system/docker"
test -s "$UPSTREAM_DOCKER/entry.sh"
test -f "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json"
bash -n "$UPSTREAM_DOCKER/entry.sh"

source_scripts=(
    nodes/orchestration/package/orchestration_package.sh
    nodes/http_transaction_handler/package/install-http-transaction-handler.sh
    nodes/attachment_registration_manager/package/install-attachment-registration-manager.sh
    nodes/agent_cache/package/install-cp-nano-agent-cache.sh
)
for source_script in "${source_scripts[@]}"; do
    test -s "$SOURCE/$source_script" || die "Required upstream service installer source is missing: $source_script"
    bash -n "$SOURCE/$source_script"
done

log "Assembling the independent Agent runtime image filesystem"
install -m 0755 "$UPSTREAM_DOCKER/entry.sh" "$IMAGE_ROOT/entry.sh"
ln -sfn /entry.sh "$IMAGE_ROOT/cp-nano-agent"
for package in "${required_packages[@]}"; do
    install -m 0755 "$INSTALL_PREFIX/$package" "$IMAGE_ROOT/nano-service-installers/$package"
done
install -m 0644 "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json" "$IMAGE_ROOT/self_managed_openappsec_manifest.json"

for package in "${required_packages[@]}"; do
    test -s "$IMAGE_ROOT/nano-service-installers/$package" || die "Installer missing from runtime image: $package"
done

# The upstream entrypoint defaults to the standalone/hybrid local mode when
# passed --standalone. No cloud registration token is generated or embedded.
! grep -R -E 'AGENT_TOKEN=[^[:space:]]+|--token[[:space:]]+[A-Za-z0-9_-]{20,}' "$IMAGE_ROOT" \
    && log "No Agent registration token was embedded"

log "Collecting the upstream and bundled utility license notices"
install -m 0644 "$SOURCE/LICENSE" "$LICENSE_ROOT/LICENSE"
install -m 0644 "$SOURCE/nodes/orchestration/package/EULA.txt" "$LICENSE_ROOT/EULA.txt"
install -m 0644 "$SOURCE/nodes/orchestration/package/Licenses-for-Third-Party-Components.txt" \
    "$LICENSE_ROOT/Licenses-for-Third-Party-Components.txt"
yq_license="$WORK/yq-MIT-LICENSE"
curl --fail --location --retry 3 --output "$yq_license" "$YQ_LICENSE_URL"
printf '%s  %s\n' "$YQ_LICENSE_SHA256" "$yq_license" | sha256sum --check --strict
install -m 0644 "$yq_license" "$LICENSE_ROOT/yq-MIT-LICENSE"

cp "$LOCK" "$DEVELOPMENT_ROOT/source.lock"
git -C "$SOURCE" show -s --format='%H%n%aI%n%s' HEAD > "$DEVELOPMENT_ROOT/source-commit.txt"
printf '%s\n' "$YQ_VERSION" > "$DEVELOPMENT_ROOT/yq-version.txt"
printf '%s\n' "$native_flags" > "$DEVELOPMENT_ROOT/cxx-flags.txt"
printf '%s\n' "CMAKE_BINARY_DIR/external" "CMAKE_BINARY_DIR/external/graphqlparser" "SOURCE_ROOT/external/graphqlparser" "generated-Bison-support-headers-staged-in-source-clone" > "$DEVELOPMENT_ROOT/generated-include-root.txt"
printf '%s\n' \
    "install-cp-nano-agent.sh" \
    "install-cp-nano-service-http-transaction-handler.sh" \
    "install-cp-nano-attachment-registration-manager.sh" \
    "install-cp-nano-agent-cache.sh" \
    > "$DEVELOPMENT_ROOT/required-service-packages.txt"

cat > /opt/forge/metadata.json <<META
{
  "schemaVersion": 1,
  "product": "openappsec-agent",
  "version": "0.1.0",
  "source": {
    "repository": "$SOURCE_REPO",
    "commit": "$SOURCE_COMMIT",
    "upstreamBuildVersion": "private",
    "license": "Apache-2.0"
  },
  "target": {
    "platform": "linux/amd64",
    "cpuTarget": "$CPU_TARGET",
    "architecture": "amd64"
  },
  "build": {
    "builderImage": "$EXPECTED_BUILDER",
    "debianSnapshot": "$EXPECTED_SNAPSHOT",
    "buildSystem": "CMake",
    "cxxFlags": "$native_flags",
    "generatedHeaderIncludeRoots": ["CMAKE_BINARY_DIR/external", "CMAKE_BINARY_DIR/external/graphqlparser", "SOURCE_ROOT/external/graphqlparser"],
    "generatedBisonSupportHeadersStagedInSourceClone": true,
    "yqVersion": "$YQ_VERSION",
    "testsRun": false,
    "packageGenerationPassed": true,
    "servicePackages": [
      "install-cp-nano-agent.sh",
      "install-cp-nano-service-http-transaction-handler.sh",
      "install-cp-nano-attachment-registration-manager.sh",
      "install-cp-nano-agent-cache.sh"
    ]
  },
  "runtime": {
    "baseImage": "$EXPECTED_BUILDER",
    "entrypoint": "/cp-nano-agent",
    "defaultArguments": ["--standalone"],
    "containerUser": "0:0",
    "registeredServer": "nginx",
    "writablePaths": [
      "/etc/cp/conf",
      "/etc/cp/data",
      "/var/log/nano_agent",
      "/tmp",
      "/var/tmp"
    ],
    "ipc": {
      "upstreamDocumentedMode": "$UPSTREAM_IPC_MODE",
      "forgeTargetMode": "private-container-pair",
      "gatewayJoinsAgentNamespace": true,
      "hostIpcRequired": false,
      "validation": "pending exact APISIX Runtime and attachment integration test"
    },
    "agentTokenEmbedded": false,
    "advancedModelIncluded": false,
    "crowdsecAuxEnabledByDefault": false
  },
  "integration": {
    "attachmentProduct": "openappsec-nginx-attachment",
    "attachmentVersion": "0.1.0",
    "gatewayRuntimeProduct": "apisix-runtime",
    "gatewayRuntimeVersion": "1.4.3",
    "nginxCoreVersion": "1.31.9",
    "tests": []
  },
  "artifactInterfaces": {
    "runtime": "/opt/forge/artifacts/runtime",
    "development": "/opt/forge/artifacts/development"
  }
}
META

cp "$LOCK" /opt/forge/source.lock
cat > "$DEVELOPMENT_ROOT/README.txt" <<'NOTE'
The runtime image preserves upstream open-appsec Nano service installers.
At startup, /cp-nano-agent --standalone installs orchestration, HTTP Transaction
Handler, Attachment Registration Manager and Agent Cache. The Agent expects
registered_server=nginx and must share an IPC namespace with its protected
NGINX attachment. No cloud registration token or advanced model is included.
NOTE

cp -a "$IMAGE_ROOT/." "$ARTIFACT_ROOT/"
(
    cd /opt/forge/artifacts
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS
    sha256sum --check --strict SHA256SUMS
)
log "open-appsec Agent source build and upstream package generation passed"

yq_binary="$WORK/yq_linux_amd64"
curl --fail --location --retry 3 --output "$yq_binary" "$YQ_URL"
printf '%s  %s\n' "$YQ_SHA256" "$yq_binary" | sha256sum --check --strict
install -m 0755 "$yq_binary" /usr/local/bin/yq
yq --version | grep -F "$YQ_VERSION"

log "Configuring the upstream CMake project for a generic x86-64 target"
native_flags="$cpu_flags -O2 -fPIC -Wall -Wno-terminate"
# The upstream GraphQL parser generates Ast.h under CMAKE_BINARY_DIR/external/graphqlparser,
# but WAAP consumers include it as graphqlparser/Ast.h. Generate that provider first and
# expose CMAKE_BINARY_DIR/external as an explicit build-only include root.
cmake -S "$SOURCE" -B "$BUILD" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$INSTALL_PREFIX" \
    -DCMAKE_CXX_FLAGS="$native_flags -I$BUILD/external -I$BUILD/external/graphqlparser -I$SOURCE/external/graphqlparser" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON

log "Generating the pinned upstream GraphQL parser headers"
cmake --build "$BUILD" --target graphqlparser --parallel "$JOBS"
test -s "$BUILD/external/graphqlparser/Ast.h"
test -s "$BUILD/external/graphqlparser/AstVisitor.h"
test -s "$BUILD/external/graphqlparser/location.hh"
test -s "$BUILD/external/graphqlparser/position.hh"
test -s "$BUILD/external/graphqlparser/stack.hh"
test -s "$BUILD/external/graphqlparser/c/GraphQLAst.h"

# Upstream's AstNode.h uses a quoted include for location.hh. Some consumers
# compile that header via the source-tree include path and do not inherit the
# GraphQL parser target's generated include directory. Stage Bison's generated
# support headers beside the vendored header in this disposable source clone.
for header in location.hh position.hh stack.hh; do
    install -m 0644 "$BUILD/external/graphqlparser/$header" "$SOURCE/external/graphqlparser/$header"
done

log "Building the Agent, HTTP Transaction Handler, Attachment Registration Manager and Cache"
cmake --build "$BUILD" --parallel "$JOBS"
cmake --install "$BUILD"

log "Generating the upstream self-extracting service installation packages"
cmake --build "$BUILD" --target package --parallel "$JOBS"

required_packages=(
    install-cp-nano-agent.sh
    install-cp-nano-service-http-transaction-handler.sh
    install-cp-nano-attachment-registration-manager.sh
    install-cp-nano-agent-cache.sh
)
for package in "${required_packages[@]}"; do
    bundle="$INSTALL_PREFIX/$package"
    test -s "$bundle" || die "Required upstream installer package was not generated: $package"
    # gen_package() emits Makeself self-extracting archives; validate the
    # shell launcher, not the binary archive payload appended to the script.
    IFS= read -r bundle_shebang < "$bundle"
    [[ "$bundle_shebang" == "#!/bin/sh" || "$bundle_shebang" == "#!/bin/bash" ]] || die "Unexpected installer bundle launcher: $package"
done

UPSTREAM_DOCKER="$SOURCE/build_system/docker"
test -s "$UPSTREAM_DOCKER/entry.sh"
test -f "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json"
bash -n "$UPSTREAM_DOCKER/entry.sh"

source_scripts=(
    nodes/orchestration/package/orchestration_package.sh
    nodes/http_transaction_handler/package/install-http-transaction-handler.sh
    nodes/attachment_registration_manager/package/install-attachment-registration-manager.sh
    nodes/agent_cache/package/install-cp-nano-agent-cache.sh
)
for source_script in "${source_scripts[@]}"; do
    test -s "$SOURCE/$source_script" || die "Required upstream service installer source is missing: $source_script"
    bash -n "$SOURCE/$source_script"
done

log "Assembling the independent Agent runtime image filesystem"
install -m 0755 "$UPSTREAM_DOCKER/entry.sh" "$IMAGE_ROOT/entry.sh"
ln -sfn /entry.sh "$IMAGE_ROOT/cp-nano-agent"
for package in "${required_packages[@]}"; do
    install -m 0755 "$INSTALL_PREFIX/$package" "$IMAGE_ROOT/nano-service-installers/$package"
done
install -m 0644 "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json" "$IMAGE_ROOT/self_managed_openappsec_manifest.json"

for package in "${required_packages[@]}"; do
    test -s "$IMAGE_ROOT/nano-service-installers/$package" || die "Installer missing from runtime image: $package"
done

# The upstream entrypoint defaults to the standalone/hybrid local mode when
# passed --standalone. No cloud registration token is generated or embedded.
! grep -R -E 'AGENT_TOKEN=[^[:space:]]+|--token[[:space:]]+[A-Za-z0-9_-]{20,}' "$IMAGE_ROOT" \
    && log "No Agent registration token was embedded"

log "Collecting the upstream and bundled utility license notices"
install -m 0644 "$SOURCE/LICENSE" "$LICENSE_ROOT/LICENSE"
install -m 0644 "$SOURCE/nodes/orchestration/package/EULA.txt" "$LICENSE_ROOT/EULA.txt"
install -m 0644 "$SOURCE/nodes/orchestration/package/Licenses-for-Third-Party-Components.txt" \
    "$LICENSE_ROOT/Licenses-for-Third-Party-Components.txt"
yq_license="$WORK/yq-MIT-LICENSE"
curl --fail --location --retry 3 --output "$yq_license" "$YQ_LICENSE_URL"
printf '%s  %s\n' "$YQ_LICENSE_SHA256" "$yq_license" | sha256sum --check --strict
install -m 0644 "$yq_license" "$LICENSE_ROOT/yq-MIT-LICENSE"

cp "$LOCK" "$DEVELOPMENT_ROOT/source.lock"
git -C "$SOURCE" show -s --format='%H%n%aI%n%s' HEAD > "$DEVELOPMENT_ROOT/source-commit.txt"
printf '%s\n' "$YQ_VERSION" > "$DEVELOPMENT_ROOT/yq-version.txt"
printf '%s\n' "$native_flags" > "$DEVELOPMENT_ROOT/cxx-flags.txt"
printf '%s\n' "CMAKE_BINARY_DIR/external" "CMAKE_BINARY_DIR/external/graphqlparser" "SOURCE_ROOT/external/graphqlparser" "generated-Bison-support-headers-staged-in-source-clone" > "$DEVELOPMENT_ROOT/generated-include-root.txt"
printf '%s\n' \
    "install-cp-nano-agent.sh" \
    "install-cp-nano-service-http-transaction-handler.sh" \
    "install-cp-nano-attachment-registration-manager.sh" \
    "install-cp-nano-agent-cache.sh" \
    > "$DEVELOPMENT_ROOT/required-service-packages.txt"

cat > /opt/forge/metadata.json <<META
{
  "schemaVersion": 1,
  "product": "openappsec-agent",
  "version": "0.1.0",
  "source": {
    "repository": "$SOURCE_REPO",
    "commit": "$SOURCE_COMMIT",
    "upstreamBuildVersion": "private",
    "license": "Apache-2.0"
  },
  "target": {
    "platform": "linux/amd64",
    "cpuTarget": "$CPU_TARGET",
    "architecture": "amd64"
  },
  "build": {
    "sourcePatches": [
      {
        "file": "components/utils/utilities/nginx_conf_collector/CMakeLists.txt",
        "sha256": "$COLLECTOR_INSTALL_PATCH_SHA256",
        "reason": "Resolve the built nginx_conf_collector_bin target when installing the renamed central manager helper."
      }
    ],
    "builderImage": "$EXPECTED_BUILDER",
    "debianSnapshot": "$EXPECTED_SNAPSHOT",
    "buildSystem": "CMake",
    "cxxFlags": "$native_flags",
    "generatedHeaderIncludeRoots": ["CMAKE_BINARY_DIR/external", "CMAKE_BINARY_DIR/external/graphqlparser", "SOURCE_ROOT/external/graphqlparser"],
    "generatedBisonSupportHeadersStagedInSourceClone": true,
    "yqVersion": "$YQ_VERSION",
    "testsRun": false,
    "packageGenerationPassed": true,
    "servicePackages": [
      "install-cp-nano-agent.sh",
      "install-cp-nano-service-http-transaction-handler.sh",
      "install-cp-nano-attachment-registration-manager.sh",
      "install-cp-nano-agent-cache.sh"
    ]
  },
  "runtime": {
    "baseImage": "$EXPECTED_BUILDER",
    "entrypoint": "/cp-nano-agent",
    "defaultArguments": ["--standalone"],
    "containerUser": "0:0",
    "registeredServer": "nginx",
    "writablePaths": [
      "/etc/cp/conf",
      "/etc/cp/data",
      "/var/log/nano_agent",
      "/tmp",
      "/var/tmp"
    ],
    "ipc": {
      "upstreamDocumentedMode": "$UPSTREAM_IPC_MODE",
      "forgeTargetMode": "private-container-pair",
      "gatewayJoinsAgentNamespace": true,
      "hostIpcRequired": false,
      "validation": "pending exact APISIX Runtime and attachment integration test"
    },
    "agentTokenEmbedded": false,
    "advancedModelIncluded": false,
    "crowdsecAuxEnabledByDefault": false
  },
  "integration": {
    "attachmentProduct": "openappsec-nginx-attachment",
    "attachmentVersion": "0.1.0",
    "gatewayRuntimeProduct": "apisix-runtime",
    "gatewayRuntimeVersion": "1.4.3",
    "nginxCoreVersion": "1.31.9",
    "tests": []
  },
  "artifactInterfaces": {
    "runtime": "/opt/forge/artifacts/runtime",
    "development": "/opt/forge/artifacts/development"
  }
}
META

cp "$LOCK" /opt/forge/source.lock
cat > "$DEVELOPMENT_ROOT/README.txt" <<'NOTE'
The runtime image preserves upstream open-appsec Nano service installers.
At startup, /cp-nano-agent --standalone installs orchestration, HTTP Transaction
Handler, Attachment Registration Manager and Agent Cache. The Agent expects
registered_server=nginx and must share an IPC namespace with its protected
NGINX attachment. No cloud registration token or advanced model is included.

The development artifact includes openappsec-agent-source-fixes.patch. It corrects
one pinned upstream CMake install(PROGRAMS) rule to resolve the already-built
nginx_conf_collector_bin target while preserving its intended installed name.
NOTE

cp -a "$IMAGE_ROOT/." "$ARTIFACT_ROOT/"
(
    cd /opt/forge/artifacts
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS
    sha256sum --check --strict SHA256SUMS
)
log "open-appsec Agent source build and upstream package generation passed"


log "Installing the checksum-pinned mikefarah/yq utility required by upstream packaging"
yq_binary="$WORK/yq_linux_amd64"
curl --fail --location --retry 3 --output "$yq_binary" "$YQ_URL"
printf '%s  %s\n' "$YQ_SHA256" "$yq_binary" | sha256sum --check --strict
install -m 0755 "$yq_binary" /usr/local/bin/yq
yq --version | grep -F "$YQ_VERSION"

log "Configuring the upstream CMake project for a generic x86-64 target"
native_flags="$cpu_flags -O2 -fPIC -Wall -Wno-terminate"
# The upstream GraphQL parser generates Ast.h under CMAKE_BINARY_DIR/external/graphqlparser,
# but WAAP consumers include it as graphqlparser/Ast.h. Generate that provider first and
# expose CMAKE_BINARY_DIR/external as an explicit build-only include root.
cmake -S "$SOURCE" -B "$BUILD" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$INSTALL_PREFIX" \
    -DCMAKE_CXX_FLAGS="$native_flags -I$BUILD/external -I$BUILD/external/graphqlparser -I$SOURCE/external/graphqlparser" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON

log "Generating the pinned upstream GraphQL parser headers"
cmake --build "$BUILD" --target graphqlparser --parallel "$JOBS"
test -s "$BUILD/external/graphqlparser/Ast.h"
test -s "$BUILD/external/graphqlparser/AstVisitor.h"
test -s "$BUILD/external/graphqlparser/location.hh"
test -s "$BUILD/external/graphqlparser/position.hh"
test -s "$BUILD/external/graphqlparser/stack.hh"
test -s "$BUILD/external/graphqlparser/c/GraphQLAst.h"

# Upstream's AstNode.h uses a quoted include for location.hh. Some consumers
# compile that header via the source-tree include path and do not inherit the
# GraphQL parser target's generated include directory. Stage Bison's generated
# support headers beside the vendored header in this disposable source clone.
for header in location.hh position.hh stack.hh; do
    install -m 0644 "$BUILD/external/graphqlparser/$header" "$SOURCE/external/graphqlparser/$header"
done

log "Building the Agent, HTTP Transaction Handler, Attachment Registration Manager and Cache"
cmake --build "$BUILD" --parallel "$JOBS"
cmake --install "$BUILD"

log "Generating the upstream self-extracting service installation packages"
cmake --build "$BUILD" --target package --parallel "$JOBS"

required_packages=(
    install-cp-nano-agent.sh
    install-cp-nano-service-http-transaction-handler.sh
    install-cp-nano-attachment-registration-manager.sh
    install-cp-nano-agent-cache.sh
)
for package in "${required_packages[@]}"; do
    bundle="$INSTALL_PREFIX/$package"
    test -s "$bundle" || die "Required upstream installer package was not generated: $package"
    # gen_package() emits Makeself self-extracting archives; validate the
    # shell launcher, not the binary archive payload appended to the script.
    IFS= read -r bundle_shebang < "$bundle"
    [[ "$bundle_shebang" == "#!/bin/sh" || "$bundle_shebang" == "#!/bin/bash" ]] || die "Unexpected installer bundle launcher: $package"
done

UPSTREAM_DOCKER="$SOURCE/build_system/docker"
test -s "$UPSTREAM_DOCKER/entry.sh"
test -f "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json"
bash -n "$UPSTREAM_DOCKER/entry.sh"

source_scripts=(
    nodes/orchestration/package/orchestration_package.sh
    nodes/http_transaction_handler/package/install-http-transaction-handler.sh
    nodes/attachment_registration_manager/package/install-attachment-registration-manager.sh
    nodes/agent_cache/package/install-cp-nano-agent-cache.sh
)
for source_script in "${source_scripts[@]}"; do
    test -s "$SOURCE/$source_script" || die "Required upstream service installer source is missing: $source_script"
    bash -n "$SOURCE/$source_script"
done

log "Assembling the independent Agent runtime image filesystem"
install -m 0755 "$UPSTREAM_DOCKER/entry.sh" "$IMAGE_ROOT/entry.sh"
ln -sfn /entry.sh "$IMAGE_ROOT/cp-nano-agent"
for package in "${required_packages[@]}"; do
    install -m 0755 "$INSTALL_PREFIX/$package" "$IMAGE_ROOT/nano-service-installers/$package"
done
install -m 0644 "$UPSTREAM_DOCKER/self_managed_openappsec_manifest.json" "$IMAGE_ROOT/self_managed_openappsec_manifest.json"

for package in "${required_packages[@]}"; do
    test -s "$IMAGE_ROOT/nano-service-installers/$package" || die "Installer missing from runtime image: $package"
done

# The upstream entrypoint defaults to the standalone/hybrid local mode when
# passed --standalone. No cloud registration token is generated or embedded.
! grep -R -E 'AGENT_TOKEN=[^[:space:]]+|--token[[:space:]]+[A-Za-z0-9_-]{20,}' "$IMAGE_ROOT" \
    && log "No Agent registration token was embedded"

log "Collecting the upstream and bundled utility license notices"
install -m 0644 "$SOURCE/LICENSE" "$LICENSE_ROOT/LICENSE"
install -m 0644 "$SOURCE/nodes/orchestration/package/EULA.txt" "$LICENSE_ROOT/EULA.txt"
install -m 0644 "$SOURCE/nodes/orchestration/package/Licenses-for-Third-Party-Components.txt" \
    "$LICENSE_ROOT/Licenses-for-Third-Party-Components.txt"
yq_license="$WORK/yq-MIT-LICENSE"
curl --fail --location --retry 3 --output "$yq_license" "$YQ_LICENSE_URL"
printf '%s  %s\n' "$YQ_LICENSE_SHA256" "$yq_license" | sha256sum --check --strict
install -m 0644 "$yq_license" "$LICENSE_ROOT/yq-MIT-LICENSE"

cp "$LOCK" "$DEVELOPMENT_ROOT/source.lock"
git -C "$SOURCE" show -s --format='%H%n%aI%n%s' HEAD > "$DEVELOPMENT_ROOT/source-commit.txt"
printf '%s\n' "$YQ_VERSION" > "$DEVELOPMENT_ROOT/yq-version.txt"
printf '%s\n' "$native_flags" > "$DEVELOPMENT_ROOT/cxx-flags.txt"
printf '%s\n' "CMAKE_BINARY_DIR/external" "CMAKE_BINARY_DIR/external/graphqlparser" "SOURCE_ROOT/external/graphqlparser" "generated-Bison-support-headers-staged-in-source-clone" > "$DEVELOPMENT_ROOT/generated-include-root.txt"
printf '%s\n' \
    "install-cp-nano-agent.sh" \
    "install-cp-nano-service-http-transaction-handler.sh" \
    "install-cp-nano-attachment-registration-manager.sh" \
    "install-cp-nano-agent-cache.sh" \
    > "$DEVELOPMENT_ROOT/required-service-packages.txt"

cat > /opt/forge/metadata.json <<META
{
  "schemaVersion": 1,
  "product": "openappsec-agent",
  "version": "0.1.0",
  "source": {
    "repository": "$SOURCE_REPO",
    "commit": "$SOURCE_COMMIT",
    "upstreamBuildVersion": "private",
    "license": "Apache-2.0"
  },
  "target": {
    "platform": "linux/amd64",
    "cpuTarget": "$CPU_TARGET",
    "architecture": "amd64"
  },
  "build": {
    "builderImage": "$EXPECTED_BUILDER",
    "debianSnapshot": "$EXPECTED_SNAPSHOT",
    "buildSystem": "CMake",
    "cxxFlags": "$native_flags",
    "generatedHeaderIncludeRoots": ["CMAKE_BINARY_DIR/external", "CMAKE_BINARY_DIR/external/graphqlparser", "SOURCE_ROOT/external/graphqlparser"],
    "generatedBisonSupportHeadersStagedInSourceClone": true,
    "yqVersion": "$YQ_VERSION",
    "testsRun": false,
    "packageGenerationPassed": true,
    "servicePackages": [
      "install-cp-nano-agent.sh",
      "install-cp-nano-service-http-transaction-handler.sh",
      "install-cp-nano-attachment-registration-manager.sh",
      "install-cp-nano-agent-cache.sh"
    ]
  },
  "runtime": {
    "baseImage": "$EXPECTED_BUILDER",
    "entrypoint": "/cp-nano-agent",
    "defaultArguments": ["--standalone"],
    "containerUser": "0:0",
    "registeredServer": "nginx",
    "writablePaths": [
      "/etc/cp/conf",
      "/etc/cp/data",
      "/var/log/nano_agent",
      "/tmp",
      "/var/tmp"
    ],
    "ipc": {
      "upstreamDocumentedMode": "$UPSTREAM_IPC_MODE",
      "forgeTargetMode": "private-container-pair",
      "gatewayJoinsAgentNamespace": true,
      "hostIpcRequired": false,
      "validation": "pending exact APISIX Runtime and attachment integration test"
    },
    "agentTokenEmbedded": false,
    "advancedModelIncluded": false,
    "crowdsecAuxEnabledByDefault": false
  },
  "integration": {
    "attachmentProduct": "openappsec-nginx-attachment",
    "attachmentVersion": "0.1.0",
    "gatewayRuntimeProduct": "apisix-runtime",
    "gatewayRuntimeVersion": "1.4.3",
    "nginxCoreVersion": "1.31.9",
    "tests": []
  },
  "artifactInterfaces": {
    "runtime": "/opt/forge/artifacts/runtime",
    "development": "/opt/forge/artifacts/development"
  }
}
META

cp "$LOCK" /opt/forge/source.lock
cat > "$DEVELOPMENT_ROOT/README.txt" <<'NOTE'
The runtime image preserves upstream open-appsec Nano service installers.
At startup, /cp-nano-agent --standalone installs orchestration, HTTP Transaction
Handler, Attachment Registration Manager and Agent Cache. The Agent expects
registered_server=nginx and must share an IPC namespace with its protected
NGINX attachment. No cloud registration token or advanced model is included.
NOTE

cp -a "$IMAGE_ROOT/." "$ARTIFACT_ROOT/"
(
    cd /opt/forge/artifacts
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS
    sha256sum --check --strict SHA256SUMS
)
log "open-appsec Agent source build and upstream package generation passed"
