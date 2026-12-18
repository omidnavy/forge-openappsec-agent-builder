#!/usr/bin/env bash
set -Eeuo pipefail

LOCK=/usr/share/forge/source.lock
WORK=/tmp/forge-openappsec-nginx-attachment
OR_PREFIX=/usr/local/openresty
RUNTIME_NGINX_DEV=/opt/forge/runtime-dev/nginx-src
RUNTIME_LOCK=/opt/forge/runtime-dev/apisix-runtime-source.lock
BROTLI_PREFIX="$OR_PREFIX/brotli"
ZLIB_PREFIX="$OR_PREFIX/zlib"
STAGE="$WORK/stage"
JOBS=${BUILD_JOBS:-4}
CPU_TARGET=${CPU_TARGET:-generic}

log() { printf '[forge-openappsec-nginx-attachment] %s\n' "$*"; }
die() { printf '[forge-openappsec-nginx-attachment] ERROR: %s\n' "$*" >&2; exit 1; }
field() { jq -er "$1" "$LOCK"; }

case "$CPU_TARGET" in
    generic) cpu_flags="-march=x86-64 -mtune=generic" ;;
    *) die "Unsupported CPU_TARGET: $CPU_TARGET" ;;
esac
case "$JOBS" in ''|*[!0-9]*) die "BUILD_JOBS must be a positive integer" ;; esac
test "$JOBS" -gt 0
mkdir -p "$WORK"

attachment_repo="$(field '.source.repository')"
attachment_commit="$(field '.source.commit')"
expected_brotli="$(field '.dependencies.brotli.version')"
expected_zlib="$(field '.dependencies.zlib.version')"
expected_builder="$(field '.build.builderImage')"
expected_snapshot="$(field '.build.debianSnapshot')"

[ "${BUILD_BASE_IMAGE:-}" = "$expected_builder" ] || die "Builder image differs from the locked Debian image"
[ "${DEBIAN_SNAPSHOT:-}" = "$expected_snapshot" ] || die "Debian package snapshot differs from source.lock"

expected_brotli_commit="$(field '.dependencies.brotli.sourceCommit')"
expected_zlib_commit="$(field '.dependencies.zlib.sourceCommit')"
jq -e --arg version "$expected_brotli" --arg commit "$expected_brotli_commit" '.product == "brotli-shared" and .version == $version and .source.commit == $commit and .linkage == "shared" and .build.testsRun == true' \
    /opt/forge/provider-metadata/brotli-shared.json >/dev/null
jq -e --arg version "$expected_zlib" --arg commit "$expected_zlib_commit" '.product == "zlib-shared" and .version == $version and .source.commit == $commit and .linkage == "shared" and .soname == "libz.so.1" and .build.testsRun == true' \
    /opt/forge/provider-metadata/zlib-shared.json >/dev/null

test -s "$RUNTIME_LOCK"
test -s "$RUNTIME_NGINX_DEV/build-interface.json"
test -s "$RUNTIME_NGINX_DEV/include_paths.mk"
test -s "$RUNTIME_NGINX_DEV/cc_flags.mk"
test -s "$RUNTIME_NGINX_DEV/objs/ngx_auto_config.h"
test -s "$RUNTIME_NGINX_DEV/objs/ngx_auto_headers.h"

jq -e '
    .product == "apisix-runtime"
    and .version == "1.4.3"
    and .source.commit == "265baf62de60397452f306d61b168ab2c1809d41"
    and .runtimeRelease.commit == "a582dc4dd467732119f35a05a5ee40b406897b98"
    and .runtimeRelease.nginxCoreVersion == "1.31.9"
' "$RUNTIME_LOCK" >/dev/null

jq -e '
    .openrestySourceCommit == "265baf62de60397452f306d61b168ab2c1809d41"
    and .runtimeReleaseCommit == "a582dc4dd467732119f35a05a5ee40b406897b98"
    and .nginxCoreVersion == "1.31.9"
    and .includePathCount > 0
' "$RUNTIME_NGINX_DEV/build-interface.json" >/dev/null

expected_include_paths_sha256="$(jq -er '.includePathsSha256' "$RUNTIME_NGINX_DEV/build-interface.json")"
expected_cc_flags_sha256="$(jq -er '.ccFlagsSha256' "$RUNTIME_NGINX_DEV/build-interface.json")"
expected_include_count="$(jq -er '.includePathCount' "$RUNTIME_NGINX_DEV/build-interface.json")"
actual_include_paths_sha256="$(sha256sum "$RUNTIME_NGINX_DEV/include_paths.mk" | awk '{print $1}')"
actual_cc_flags_sha256="$(sha256sum "$RUNTIME_NGINX_DEV/cc_flags.mk" | awk '{print $1}')"
actual_include_count="$(wc -l < "$RUNTIME_NGINX_DEV/include_paths.mk" | tr -d ' ')"
[ "$actual_include_paths_sha256" = "$expected_include_paths_sha256" ] || die "NGINX include manifest hash does not match build-interface.json"
[ "$actual_cc_flags_sha256" = "$expected_cc_flags_sha256" ] || die "NGINX compiler flags hash does not match build-interface.json"
[ "$actual_include_count" = "$expected_include_count" ] || die "NGINX include path count does not match build-interface.json"

nginx="$OR_PREFIX/nginx/sbin/nginx"
test -x "$nginx"
"$nginx" -V > "$WORK/nginx-v.txt" 2>&1
grep -F 'openresty/1.31.9.1' "$WORK/nginx-v.txt"
grep -F 'APISIX_RUNTIME_VER=1.4.3' "$WORK/nginx-v.txt"

log "Verifying the exact runtime NGINX include interface"
while IFS= read -r include_entry; do
    case "$include_entry" in
        /*)
            [ -d "$include_entry" ] || die "Required absolute NGINX include directory is missing: $include_entry"
            ;;
        *)
            [ -d "$RUNTIME_NGINX_DEV/$include_entry" ] || die "Required vendored NGINX include directory is missing: $include_entry"
            ;;
    esac
done < "$RUNTIME_NGINX_DEV/include_paths.mk"

mkdir -p "$STAGE"
cp -a "$RUNTIME_NGINX_DEV" "$STAGE/nginx-src"

log "Fetching and verifying open-appsec attachment source commit $attachment_commit"
SOURCE="$WORK/attachment"
mkdir -p "$SOURCE"
git -C "$SOURCE" init --quiet
git -C "$SOURCE" remote add origin "$attachment_repo"
git -C "$SOURCE" fetch --quiet --depth=1 origin "$attachment_commit"
git -C "$SOURCE" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$SOURCE" rev-parse HEAD)" = "$attachment_commit"
test -s "$SOURCE/external/cereal/archives/json.hpp" || die "Pinned attachment source is missing its vendored Cereal headers"
if [ -f "$SOURCE/.gitmodules" ]; then
    git -C "$SOURCE" submodule update --init --recursive
fi

log "Applying explicit zlib provider linkage to the upstream compression target"
(
    cd "$SOURCE"
    patch --forward --batch -p1 < /usr/share/forge/patches/link-pinned-zlib-provider.patch
)

test -d "$BROTLI_PREFIX/include/brotli"
test -e "$BROTLI_PREFIX/lib/libbrotlidec.so"
test -e "$BROTLI_PREFIX/lib/libbrotlienc.so"
test -e "$ZLIB_PREFIX/lib/libz.so"
test -s "$ZLIB_PREFIX/include/zlib.h"
export LD_LIBRARY_PATH="$BROTLI_PREFIX/lib:$ZLIB_PREFIX/lib:$OR_PREFIX/openssl3/lib:$OR_PREFIX/pcre2/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PKG_CONFIG_PATH="$BROTLI_PREFIX/lib/pkgconfig:$ZLIB_PREFIX/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
pkg-config --modversion zlib | grep -Fx "$expected_zlib"
if pkg-config --exists libbrotlidec; then
    pkg-config --modversion libbrotlidec | grep -Fx "$expected_brotli"
fi

log "Configuring only the NGINX attachment targets against the exact runtime build interface"
native_flags="-O3 -pipe -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $cpu_flags"
cmake -S /usr/share/forge/cmake -B "$WORK/build" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$STAGE" \
    -DCMAKE_C_FLAGS="$native_flags" \
    -DCMAKE_CXX_FLAGS="$native_flags -Wno-terminate" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
    -DFORGE_UPSTREAM_DIR="$SOURCE" \
    -DBROTLI_ROOT_DIR="$BROTLI_PREFIX" \
    -DBROTLI_USE_STATIC_LIBS=OFF \
    -DZLIB_ROOT="$ZLIB_PREFIX" \
    -DZLIB_INCLUDE_DIR="$ZLIB_PREFIX/include" \
    -DZLIB_LIBRARY_RELEASE="$ZLIB_PREFIX/lib/libz.so" \
    -DZLIB_LIBRARY_DEBUG="$ZLIB_PREFIX/lib/libz.so" \
    -DZLIB_USE_STATIC_LIBS=OFF

cmake --build "$WORK/build" --target ngx_module osrc_shmem_ipc --parallel "$JOBS"
cmake --install "$WORK/build"

for required in \
    libngx_module.so \
    libshmem_ipc_2.so \
    libosrc_nginx_attachment_util.so \
    libosrc_compression_utils.so \
    libosrc_shmem_ipc.so; do
    test -s "$STAGE/lib/$required" || die "Expected upstream attachment library was not built: $required"
done

log "Packaging the dynamic module and its private shared-library closure"
MODULE_DIR="$STAGE/runtime/usr/lib/nginx/modules"
LIB_DIR="$STAGE/runtime/usr/lib"
mkdir -p "$MODULE_DIR" "$LIB_DIR"
cp -a "$STAGE/lib/." "$LIB_DIR/"
mv "$LIB_DIR/libngx_module.so" "$MODULE_DIR/ngx_cp_attachment_module.so"
cp -a "$BROTLI_PREFIX"/lib/libbrotli*.so* "$LIB_DIR/"
cp -a "$ZLIB_PREFIX"/lib/libz.so* "$LIB_DIR/"

copy_runtime_shared_lib() {
    local soname="$1" source resolved filename
    source="$(ldconfig -p | awk -v name="$soname" '$1 == name { print $NF; exit }')"
    [ -n "$source" ] || die "Required C++ runtime library is not available in the pinned builder: $soname"
    resolved="$(realpath -e "$source")" || die "Cannot resolve C++ runtime library: $source"
    filename="$(basename "$resolved")"
    install -m 0755 "$resolved" "$LIB_DIR/$filename"
    if [ "$filename" != "$soname" ]; then
        ln -sfn "$filename" "$LIB_DIR/$soname"
    fi
}
copy_runtime_shared_lib libstdc++.so.6
copy_runtime_shared_lib libgcc_s.so.1
test -e "$LIB_DIR/libstdc++.so.6"
test -e "$LIB_DIR/libgcc_s.so.1"

for shared_object in "$LIB_DIR"/*.so*; do
    [ -f "$shared_object" ] && [ ! -L "$shared_object" ] || continue
    patchelf --set-rpath '$ORIGIN' "$shared_object"
done
patchelf --set-rpath '$ORIGIN/../..' "$MODULE_DIR/ngx_cp_attachment_module.so"

test -s "$MODULE_DIR/ngx_cp_attachment_module.so"
test "$(patchelf --print-rpath "$MODULE_DIR/ngx_cp_attachment_module.so")" = '$ORIGIN/../..'
test "$(patchelf --print-rpath "$LIB_DIR/libosrc_compression_utils.so")" = '$ORIGIN'
readelf -d "$MODULE_DIR/ngx_cp_attachment_module.so" | grep -q 'NEEDED.*libshmem_ipc_2'
readelf -d "$MODULE_DIR/ngx_cp_attachment_module.so" | grep -q 'NEEDED.*libosrc_nginx_attachment_util'
readelf -d "$MODULE_DIR/ngx_cp_attachment_module.so" | grep -q 'NEEDED.*libosrc_compression_utils'
readelf -d "$LIB_DIR/libosrc_nginx_attachment_util.so" | grep -q 'NEEDED.*libstdc++\.so\.6'
readelf -d "$LIB_DIR/libosrc_compression_utils.so" | grep -q 'NEEDED.*libstdc++\.so\.6'
readelf -d "$LIB_DIR/libosrc_compression_utils.so" | grep -q 'NEEDED.*libz\.so\.1'
readelf -d "$LIB_DIR/libosrc_compression_utils.so" | grep -q 'NEEDED.*libbrotlidec'
readelf -d "$LIB_DIR/libosrc_compression_utils.so" | grep -q 'NEEDED.*libbrotlienc'
test -e "$LIB_DIR/libbrotlicommon.so.1"

for shared_object in "$LIB_DIR"/*.so* "$MODULE_DIR/ngx_cp_attachment_module.so"; do
    [ -f "$shared_object" ] && [ ! -L "$shared_object" ] || continue
    ldd_output="$(env -u LD_LIBRARY_PATH ldd "$shared_object")"
    if grep -Fq 'not found' <<< "$ldd_output"; then
        printf '%s\n' "$ldd_output" >&2
        die "Unresolved shared-library dependency in $shared_object"
    fi
done

log "Loading the attachment with the exact APISIX Runtime NGINX binary"
test_prefix="$WORK/nginx-test"
mkdir -p "$test_prefix/logs"
cat > "$WORK/nginx-test.conf" <<NGINX
load_module $MODULE_DIR/ngx_cp_attachment_module.so;
daemon off;
master_process off;
error_log stderr notice;
pid $test_prefix/nginx.pid;
events { worker_connections 128; }
http {
    access_log off;
    server {
        listen 127.0.0.1:18088;
        location / {
            return 200 "forge-openappsec-nginx-module-loaded";
        }
    }
}
NGINX

env -u LD_LIBRARY_PATH "$nginx" -p "$test_prefix/" -c "$WORK/nginx-test.conf" -t
log "Exact APISIX Runtime NGINX dynamic-module load test passed"

RUNTIME=/opt/forge/artifacts/runtime
DEVELOPMENT=/opt/forge/artifacts/development
DEV_ROOT="$DEVELOPMENT/usr/share/forge/openappsec-nginx-attachment"
LICENSE_ROOT=/opt/forge/licenses/openappsec-nginx-attachment
mkdir -p "$RUNTIME/usr/lib/nginx/modules" "$DEV_ROOT" "$LICENSE_ROOT"

cp -a "$STAGE/runtime/usr/lib/." "$RUNTIME/usr/lib/"
cp "$LOCK" "$DEV_ROOT/source.lock"
cp "$RUNTIME_LOCK" "$DEV_ROOT/apisix-runtime-source.lock"
cp "$RUNTIME_NGINX_DEV/build-interface.json" "$DEV_ROOT/nginx-build-interface.json"
cp "$RUNTIME_NGINX_DEV/include_paths.mk" "$DEV_ROOT/include_paths.mk"
cp "$RUNTIME_NGINX_DEV/cc_flags.mk" "$DEV_ROOT/cc_flags.mk"
cp /opt/forge/provider-metadata/brotli-shared.json "$DEV_ROOT/brotli-provider-metadata.json"
cp /opt/forge/provider-metadata/zlib-shared.json "$DEV_ROOT/zlib-provider-metadata.json"
cp -a /usr/share/forge/cmake "$DEV_ROOT/"
cp -a /usr/share/forge/patches "$DEV_ROOT/"

mkdir -p "$DEV_ROOT/upstream-source"
cp -a "$SOURCE/." "$DEV_ROOT/upstream-source/"
rm -rf "$DEV_ROOT/upstream-source/.git"
find "$SOURCE" -maxdepth 5 -type f \( -iname 'LICENSE' -o -iname 'LICENSE.*' -o -iname 'COPYING' -o -iname 'COPYING.*' \) -print0 |
while IFS= read -r -d '' license_file; do
    relative="${license_file#"$SOURCE"/}"
    mkdir -p "$LICENSE_ROOT/$(dirname "$relative")"
    cp "$license_file" "$LICENSE_ROOT/$relative"
done
test -s "$LICENSE_ROOT/LICENSE" || die "Upstream attachment license was not collected"
for runtime_notice in libstdc++6 libgcc-s1; do
    notice="/usr/share/doc/$runtime_notice/copyright"
    test -s "$notice" || die "Missing copyright notice for bundled $runtime_notice"
    cp "$notice" "$LICENSE_ROOT/$runtime_notice-copyright"
done

cat > "$DEV_ROOT/load-module.conf" <<'CONF'
# Add this directive in the main NGINX context.
load_module /usr/lib/nginx/modules/ngx_cp_attachment_module.so;
CONF

cmake_version="$(cmake --version | sed -n '1p')"
compiler="$(cc --version | sed -n '1p')"
cxx_compiler="$(c++ --version | sed -n '1p')"
patchelf_version="$(patchelf --version)"
zlib_linkage_patch_sha256="$(sha256sum /usr/share/forge/patches/link-pinned-zlib-provider.patch | awk '{print $1}')"
nginx_interface_sha256="$(sha256sum "$RUNTIME_NGINX_DEV/build-interface.json" | awk '{print $1}')"
brotli_metadata_sha256="$(sha256sum /opt/forge/provider-metadata/brotli-shared.json | awk '{print $1}')"
zlib_metadata_sha256="$(sha256sum /opt/forge/provider-metadata/zlib-shared.json | awk '{print $1}')"
jq --arg compiler "$compiler" \
   --arg cxx_compiler "$cxx_compiler" \
   --arg cmake "$cmake_version" \
   --arg patchelf "$patchelf_version" \
   --arg cpu "$CPU_TARGET" \
   --arg commit "$attachment_commit" \
   --arg brotli "$expected_brotli" \
   --arg brotli_commit "$expected_brotli_commit" \
   --arg zlib "$(pkg-config --modversion zlib)" \
   --arg zlib_commit "$expected_zlib_commit" \
   --arg builder "$expected_builder" \
   --arg snapshot "$expected_snapshot" \
   --arg zlib_patch_sha256 "$zlib_linkage_patch_sha256" \
   --arg nginx_interface_sha256 "$nginx_interface_sha256" \
   --arg brotli_metadata_sha256 "$brotli_metadata_sha256" \
   --arg zlib_metadata_sha256 "$zlib_metadata_sha256" \
   --arg runtime_nginx "1.31.9" \
   '. + {
      build: {
        builderImage: $builder,
        debianSnapshot: $snapshot,
        zlibLinkagePatchSha256: $zlib_patch_sha256,
        nginxBuildInterfaceSha256: $nginx_interface_sha256,
        brotliProviderMetadataSha256: $brotli_metadata_sha256,
        zlibProviderMetadataSha256: $zlib_metadata_sha256,
        compiler: $compiler,
        cxxCompiler: $cxx_compiler,
        cmake: $cmake,
        patchelf: $patchelf,
        cpuTarget: $cpu,
        attachmentCommit: $commit,
        brotliVersion: $brotli,
        brotliSourceCommit: $brotli_commit,
        zlibVersion: $zlib,
        zlibSourceCommit: $zlib_commit,
        testsRun: true,
        nginxDynamicModuleLoadTest: true,
        testedNginxCoreVersion: $runtime_nginx
      },
      integration: {
        runtimeProduct: "apisix-runtime",
        runtimeVersion: "1.4.3",
        agentIncluded: false,
        runtimeInspectionTested: false,
        modulePath: "/usr/lib/nginx/modules/ngx_cp_attachment_module.so",
        sharedLibraryInstallPath: "/usr/lib",
        moduleRunpath: "$ORIGIN/../..",
        sharedLibraryRunpath: "$ORIGIN"
      }
   }' "$LOCK" > /opt/forge/metadata.json

cp "$LOCK" /opt/forge/source.lock
log "open-appsec NGINX attachment artifact build and exact-runtime load test passed"
