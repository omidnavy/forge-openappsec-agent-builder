#!/usr/bin/env bash
set -Eeuo pipefail

LOCK=/usr/share/forge/source.lock
PREFIX=/usr/local/openresty
WORK=/tmp/forge-apisix-runtime
JOBS=${BUILD_JOBS:-4}
CPU_TARGET=${CPU_TARGET:-generic}

log() { printf '[forge-apisix-runtime] %s\n' "$*"; }
die() { printf '[forge-apisix-runtime] ERROR: %s\n' "$*" >&2; exit 1; }
field() { jq -er "$1" "$LOCK"; }

clone_commit() {
    local repository="$1" tag="$2" commit="$3" destination="$4" keep_git="${5:-false}"
    rm -rf "$destination"
    mkdir -p "$destination"
    git -C "$destination" init -q
    git -C "$destination" remote add origin "$repository"
    fetched=0
    for attempt in 1 2 3 4 5; do
        if git -c http.version=HTTP/1.1 -C "$destination" fetch --quiet --depth=1 origin "refs/tags/$tag"; then
            fetched=1
            break
        fi
        log "Retrying $repository fetch ($attempt/5)"
        sleep "$((attempt * 5))"
    done
    test "$fetched" = 1 || die "Unable to fetch pinned source tag $tag from $repository"
    git -C "$destination" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$destination" rev-parse HEAD)" = "$commit"
    if [ "$keep_git" != "true" ]; then rm -rf "$destination/.git"; fi
}

mkdir -p "$WORK" /opt/forge/artifacts /opt/forge/provider-metadata /opt/forge/licenses
openresty_version="$(field '.source.version')"
openresty_url="$(field '.source.archiveUrl')"
openresty_sha="$(field '.source.archiveSha256')"
openresty_archive="$WORK/openresty-$openresty_version.tar.gz"
openresty_src="$WORK/openresty-$openresty_version"
zlib_version="$(field '.dependencies.zlib.version')"
zlib_url="$(field '.dependencies.zlib.archiveUrl')"
zlib_sha="$(field '.dependencies.zlib.archiveSha256')"
zlib_archive="$WORK/zlib-$zlib_version.tar.gz"
zlib_src="$WORK/zlib-$zlib_version"

log "Fetching and verifying OpenResty $openresty_version source archive"
curl --fail --location --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 --max-time 300 --output "$openresty_archive" "$openresty_url"
printf '%s  %s\n' "$openresty_sha" "$openresty_archive" | sha256sum --check --status
tar --extract --gzip --file "$openresty_archive" --directory "$WORK"
test -d "$openresty_src"

log "Fetching and verifying zlib $zlib_version source archive"
curl --fail --location --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 --max-time 300 --output "$zlib_archive" "$zlib_url"
printf '%s  %s\n' "$zlib_sha" "$zlib_archive" | sha256sum --check --status
mkdir -p "$zlib_src"
tar --extract --gzip --file "$zlib_archive" --directory "$zlib_src" --strip-components=1
test -s "$zlib_src/zlib.h"

module() {
    local key="$1" directory="$2"
    local repository tag commit
    repository="$(field ".modules.$key.repository")"
    tag="$(field ".modules.$key.tag")"
    commit="$(field ".modules.$key.commit")"
    clone_commit "$repository" "$tag" "$commit" "$directory"
}

log "Fetching pinned APISIX Runtime NGINX modules"
module mod_dubbo "$WORK/mod_dubbo"
module ngx_multi_upstream_module "$WORK/ngx_multi_upstream_module"
module apisix_nginx_module "$WORK/apisix-nginx-module"
module wasm_nginx_module "$WORK/wasm-nginx-module"
module lua_var_nginx_module "$WORK/lua-var-nginx-module"
module lua_resty_events "$WORK/lua-resty-events"
module ngx_http_ffi_client "$WORK/ngx_http_ffi_client"
module lua_resty_limit_traffic "$WORK/lua-resty-limit-traffic"

log "Applying the APISIX Runtime 1.4.3 patch set"
(
    cd "$WORK/ngx_multi_upstream_module"
    ./patch.sh "$openresty_src"
)
(
    cd "$WORK/apisix-nginx-module/patch"
    ./patch.sh "$openresty_src"
)

log "Building Wasmtime C API $(field '.dependencies.wasmtime.version')"
wasmtime_version="$(field '.dependencies.wasmtime.version')"
wasmtime_repository="$(field '.dependencies.wasmtime.repository')"
wasmtime_tag="$(field '.dependencies.wasmtime.tag')"
wasmtime_commit="$(field '.dependencies.wasmtime.commit')"
clone_commit "$wasmtime_repository" "$wasmtime_tag" "$wasmtime_commit" "$WORK/wasmtime" true
(
    cd "$WORK/wasmtime"
    submodules_fetched=0
    for attempt in 1 2 3 4 5; do
        if git -c http.version=HTTP/1.1 submodule update --init --recursive; then
            submodules_fetched=1
            break
        fi
        log "Retrying Wasmtime submodule fetch ($attempt/5)"
        sleep "$((attempt * 5))"
    done
    test "$submodules_fetched" = 1 || die "Unable to fetch the pinned Wasmtime submodules"
    export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
    export CARGO_PROFILE_RELEASE_LTO=thin
    export CARGO_BUILD_JOBS="$JOBS"
    export RUSTFLAGS="-C target-cpu=x86-64"
    cargo build --release --locked --manifest-path crates/c-api/Cargo.toml
)
wasmtime_lib="$WORK/wasmtime/target/release/libwasmtime.so"
test -s "$wasmtime_lib"
wasmtime_dir="$WORK/wasm-nginx-module/wasmtime-c-api"
mkdir -p "$wasmtime_dir/include" "$wasmtime_dir/lib"
cp -a "$WORK/wasmtime/crates/c-api/include/." "$wasmtime_dir/include/"
wasm_c_api_include="$WORK/wasmtime/crates/c-api/wasm-c-api/include"
wasm_c_api_commit="$(field '.dependencies.wasmtime.wasmCapi.commit')"
test "$(git -C "$WORK/wasmtime/crates/c-api/wasm-c-api" rev-parse HEAD)" = "$wasm_c_api_commit"
test -s "$wasm_c_api_include/wasm.h"
install -m 0644 "$wasm_c_api_include/wasm.h" "$wasmtime_dir/include/wasm.h"
test -s "$wasmtime_dir/include/wasm.h"
install -m 0755 "$wasmtime_lib" "$wasmtime_dir/lib/libwasmtime.so"
if [ -f "$WORK/wasmtime/target/release/libwasmtime.a" ]; then
    install -m 0644 "$WORK/wasmtime/target/release/libwasmtime.a" "$wasmtime_dir/lib/libwasmtime.a"
fi
install -d "$PREFIX/wasmtime-c-api/include" "$PREFIX/wasmtime-c-api/lib"
cp -a "$wasmtime_dir/include/." "$PREFIX/wasmtime-c-api/include/"
cp -a "$wasmtime_dir/lib/." "$PREFIX/wasmtime-c-api/lib/"

log "Replacing the bundled APISIX traffic-limit Lua library"
limit_bundle="$openresty_src/bundle/lua-resty-limit-traffic-0.09"
test -d "$limit_bundle"
rm -rf "$limit_bundle"
cp -a "$WORK/lua-resty-limit-traffic" "$limit_bundle"

log "Preparing the LuaJIT module API and configuring OpenResty"
ngx_lua_bundle_dir="$(find "$openresty_src/bundle" -maxdepth 1 -type d -name 'ngx_lua-*' -print -quit)"
test -n "$ngx_lua_bundle_dir"
export NGX_HTTP_LUA_MODULE_DIR="$ngx_lua_bundle_dir"

case "$CPU_TARGET" in
    generic) cpu_flags="-march=x86-64 -mtune=generic" ;;
    *) die "Unsupported CPU_TARGET: $CPU_TARGET" ;;
esac

zlib_opt="-O3 -pipe -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $cpu_flags"

openssl_prefix="$PREFIX/openssl3"
pcre_prefix="$PREFIX/pcre2"
wasmtime_prefix="$PREFIX/wasmtime-c-api"
openssl_dev=/opt/forge/provider-development/openssl/usr/local/openresty/openssl3
pcre_dev=/opt/forge/provider-development/pcre2/usr/local/openresty/pcre2
mkdir -p "$openssl_prefix" "$pcre_prefix"
cp -a "$openssl_dev/include" "$openssl_prefix/include"
cp -a "$pcre_dev/include" "$pcre_prefix/include"
export PATH="$pcre_dev/bin:$PATH"
export PKG_CONFIG_PATH="$pcre_dev/lib/pkgconfig:$openssl_dev/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
cc_opt="-DAPISIX_RUNTIME_VER=1.4.3 -DNGX_LUA_ABORT_AT_PANIC -O3 -pipe -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $cpu_flags -I$openssl_prefix/include -I$pcre_prefix/include"
ld_opt="-L$openssl_prefix/lib -L$pcre_prefix/lib -L$wasmtime_prefix/lib -Wl,-rpath,$openssl_prefix/lib:$pcre_prefix/lib:$wasmtime_prefix/lib -Wl,-z,relro -Wl,-z,now -Wl,--as-needed"
luajit_xcflags="-DLUAJIT_NUMMODE=2 -DLUAJIT_ENABLE_LUA52COMPAT"

(
    cd "$openresty_src"
    ./configure --prefix="$PREFIX" \
        --with-zlib="$zlib_src" \
        --with-zlib-opt="$zlib_opt" \
        --with-cc-opt="$cc_opt" \
        --with-ld-opt="$ld_opt" \
        --add-module="$WORK/mod_dubbo" \
        --add-module="$WORK/ngx_multi_upstream_module" \
        --add-module="$WORK/apisix-nginx-module" \
        --add-module="$WORK/apisix-nginx-module/src/stream" \
        --add-module="$WORK/apisix-nginx-module/src/meta" \
        --add-module="$WORK/wasm-nginx-module" \
        --add-module="$WORK/lua-var-nginx-module" \
        --add-module="$WORK/lua-resty-events" \
        --add-module="$WORK/ngx_http_ffi_client" \
        --with-poll_module \
        --with-pcre \
        --with-pcre-jit \
        --without-http_rds_json_module \
        --without-http_rds_csv_module \
        --without-lua_rds_parser \
        --with-stream \
        --with-stream_ssl_module \
        --with-stream_ssl_preread_module \
        --with-stream_realip_module \
        --with-http_v2_module \
        --with-http_v3_module \
        --without-mail_pop3_module \
        --without-mail_imap_module \
        --without-mail_smtp_module \
        --with-http_stub_status_module \
        --with-http_realip_module \
        --with-http_addition_module \
        --with-http_auth_request_module \
        --with-http_secure_link_module \
        --with-http_random_index_module \
        --with-http_gzip_static_module \
        --with-http_sub_module \
        --with-http_dav_module \
        --with-http_flv_module \
        --with-http_mp4_module \
        --with-http_gunzip_module \
        --with-http_ssl_module \
        --with-threads \
        --with-compat \
        --with-luajit-xcflags="$luajit_xcflags" \
        -j"$JOBS"
    if ! make -j"$JOBS" > "$WORK/openresty-build.log" 2>&1; then
        tail -n 200 "$WORK/openresty-build.log" >&2
        exit 1
    fi
    make install
)

log "Installing APISIX Runtime Lua modules"
install -d "$PREFIX/lualib/resty/events" "$PREFIX/lualib/resty/events/compat" "$PREFIX/lualib/resty"
install -m 0644 "$WORK/lua-resty-events/lualib/resty/events/"*.lua "$PREFIX/lualib/resty/events/"
install -m 0644 "$WORK/lua-resty-events/lualib/resty/events/compat/"*.lua "$PREFIX/lualib/resty/events/compat/"
install -m 0644 "$WORK/ngx_http_ffi_client/lib/resty/ngx_http_ffi_client.lua" "$PREFIX/lualib/resty/"
OPENRESTY_PREFIX="$PREFIX" make -C "$WORK/apisix-nginx-module" install
OPENRESTY_PREFIX="$PREFIX" make -C "$WORK/wasm-nginx-module" install
install -d "$PREFIX/lualib/resty/ngxvar"
install -m 0644 "$WORK/lua-var-nginx-module/lib/resty/ngxvar.lua" "$PREFIX/lualib/resty/"
cp -a "$WORK/lua-var-nginx-module/lib/resty/ngxvar/." "$PREFIX/lualib/resty/ngxvar/"

nginx="$PREFIX/nginx/sbin/nginx"
luajit="$PREFIX/luajit/bin/luajit"
openssl="$openssl_dev/bin/openssl"
pcre2_config="$pcre_dev/bin/pcre2-config"
pcre2_test="$pcre_dev/bin/pcre2test"
test -x "$nginx" && test -x "$luajit" && test -x "$openssl" && test -x "$pcre2_config"

log "Validating the NGINX/OpenResty build and dynamic dependency closure"
"$nginx" -V > "$WORK/nginx-v.txt" 2>&1
grep -F 'openresty/1.31.9.1' "$WORK/nginx-v.txt"
grep -F 'APISIX_RUNTIME_VER=1.4.3' "$WORK/nginx-v.txt"
grep -F -- '--with-http_v3_module' "$WORK/nginx-v.txt"
grep -F -- '--with-pcre-jit' "$WORK/nginx-v.txt"
"$luajit" -e 'assert(jit.status()); assert(jit.version:match("2%.1")); print(jit.version)'
LD_LIBRARY_PATH="$openssl_prefix/lib:$pcre_prefix/lib:$wasmtime_prefix/lib" "$luajit" -e 'local ffi=require("ffi"); local crypto=ffi.load("crypto"); assert(crypto); print("LuaJIT FFI OpenSSL load passed")'
"$openssl" version | grep -F 'OpenSSL 3.5.10 '
LD_LIBRARY_PATH="$pcre_prefix/lib" "$pcre2_config" --version | grep -Fx '10.49'
jit_status=0
LD_LIBRARY_PATH="$pcre_prefix/lib" "$pcre2_test" -C jit > "$WORK/pcre2-jit-status.txt" || jit_status=$?
test "$jit_status" -eq 1
grep -Fx 1 "$WORK/pcre2-jit-status.txt"
jitusable_status=0
LD_LIBRARY_PATH="$pcre_prefix/lib" "$pcre2_test" -C jitusable > "$WORK/pcre2-jitusable-status.txt" || jitusable_status=$?
test "$jitusable_status" -eq 0
grep -Fx 0 "$WORK/pcre2-jitusable-status.txt"
readelf -d "$nginx" | grep -q 'NEEDED.*libssl.so.3'
readelf -d "$nginx" | grep -q 'NEEDED.*libcrypto.so.3'
readelf -d "$nginx" | grep -q 'NEEDED.*libpcre2-8.so.0'
LD_LIBRARY_PATH="$openssl_prefix/lib:$pcre_prefix/lib:$wasmtime_prefix/lib" ldd -r "$nginx"

log "Running NGINX configuration and Lua HTTP smoke tests"
smoke_dir="$WORK/smoke"
mkdir -p "$smoke_dir"
"$openssl" req -x509 -newkey rsa:2048 -nodes -keyout "$smoke_dir/server.key" -out "$smoke_dir/server.crt" -subj "/CN=localhost" -days 1

cat > "$smoke_dir/nginx.conf" <<'NGINX'
daemon on;
master_process on;
error_log stderr notice;
pid /tmp/forge-apisix-nginx.pid;
events { worker_connections 128; }
http {
    wasm_vm wasmtime;
    access_log off;
    server {
        listen 127.0.0.1:18080;
        location / {
            content_by_lua_block {
                ngx.say("forge-apisix-runtime-ok")
            }
        }
    }
    server {
        listen 127.0.0.1:18443 ssl;
        ssl_certificate server.crt;
        ssl_certificate_key server.key;
        ssl_protocols TLSv1.2 TLSv1.3;
        location / {
            return 200 "forge-apisix-tls-ok";
        }
    }
}
NGINX
"$nginx" -p "$smoke_dir/" -c "$smoke_dir/nginx.conf" -t
"$nginx" -p "$smoke_dir/" -c "$smoke_dir/nginx.conf"
cleanup() {
    "$nginx" -p "$smoke_dir/" -c "$smoke_dir/nginx.conf" -s quit >/dev/null 2>&1 || true
}
trap cleanup EXIT
ready=0
for attempt in $(seq 1 40); do
    if curl --fail --silent --show-error --max-time 1 http://127.0.0.1:18080/ > "$smoke_dir/response.txt" 2>/dev/null; then ready=1; break; fi
    sleep 0.25
done
test "$ready" = 1
grep -Fx 'forge-apisix-runtime-ok' "$smoke_dir/response.txt"
curl --insecure --fail --silent --show-error --max-time 3 https://127.0.0.1:18443/ > "$smoke_dir/tls-response.txt"
grep -Fx 'forge-apisix-tls-ok' "$smoke_dir/tls-response.txt"
cleanup
trap - EXIT

log "Collecting runtime, development, provenance and license artifacts"
runtime=/opt/forge/artifacts/runtime
development=/opt/forge/artifacts/development
mkdir -p "$runtime/usr/local" "$development/usr/share/forge/apisix-runtime" "$development/usr/local/openresty" /opt/forge/licenses/openresty

cp -a "$PREFIX" "$runtime/usr/local/"
rm -rf "$runtime/usr/local/openresty/openssl3/include" "$runtime/usr/local/openresty/pcre2/include"
cp -a /opt/forge/provider-development/openssl/. "$development/"
cp -a /opt/forge/provider-development/pcre2/. "$development/"
mkdir -p "$development/usr/local/openresty/luajit"
cp -a "$PREFIX/luajit/include" "$development/usr/local/openresty/luajit/"
cp "$WORK/nginx-v.txt" "$development/usr/share/forge/apisix-runtime/nginx-v.txt"

log "Exporting the exact patched NGINX source and dynamic-module build interface"
# OpenResty's configure/build process copies the bundled NGINX source into
# build/nginx-* and applies the runtime patches/configuration there. The
# generated objs/Makefile and auto headers live in that build tree, not bundle/.
nginx_source="$(find "$openresty_src/build" -mindepth 1 -maxdepth 1 -type d -name 'nginx-*' -print -quit)"
[ -n "$nginx_source" ] || die "OpenResty NGINX build source directory was not found under $openresty_src/build"
[ -s "$nginx_source/objs/Makefile" ] || die "NGINX build tree is missing objs/Makefile: $nginx_source"
[ -s "$nginx_source/objs/ngx_auto_config.h" ] || die "NGINX build tree is missing objs/ngx_auto_config.h: $nginx_source"
[ -s "$nginx_source/objs/ngx_auto_headers.h" ] || die "NGINX build tree is missing objs/ngx_auto_headers.h: $nginx_source"

nginx_dev="$development/usr/share/forge/apisix-runtime/nginx-src"
mkdir -p "$nginx_dev"
tar --create --file=- --directory="$nginx_source" \
    --exclude='*.o' --exclude='*.a' --exclude='*.so' --exclude='*.so.*' \
    --exclude='*.d' --exclude='objs/nginx' . | \
    tar --extract --file=- --directory="$nginx_dev"

# The open-appsec attachment's CMake shim consumes these two files.
# Keep relative NGINX paths relocatable; preserve provider/system paths and
# vendor every other build-tree include directory into this development
# interface. No /tmp/forge-* path may escape into the exported manifest.
printf '%s\n' "$cc_opt" > "$nginx_dev/cc_flags.mk"
all_incs_raw="$(grep -v '\$(ALL_INCS)' "$nginx_source/objs/Makefile" | \
    gawk '/ALL_INCS/' RS='\n\n' ORS=' ' | tr '\\' ' ')"
all_incs_raw="${all_incs_raw/ALL_INCS =/}"
all_incs_raw="$(sed 's/-I//g' <<< "$all_incs_raw")"
: > "$nginx_dev/include_paths.mk"

copy_nginx_include_dir() {
    local source_dir="$1" relative_dir="$2" destination resolved_source
    destination="$nginx_dev/$relative_dir"
    resolved_source="$(realpath -e "$source_dir")" || die "NGINX include directory does not resolve: $source_dir"
    [ -d "$resolved_source" ] || die "NGINX include path is not a directory: $source_dir -> $resolved_source"
    mkdir -p "$destination"
    tar --create --file=- --directory="$resolved_source" \
        --exclude='.git' --exclude='*.o' --exclude='*.a' --exclude='*.so' --exclude='*.so.*' \
        --exclude='*.d' . | \
        tar --extract --file=- --directory="$destination"
    [ -d "$destination" ] || die "Vendored NGINX include directory was not created: $destination"
}

# The NGINX build tree can contain addon include directories represented by
# symlinks into OpenResty/Forge module source trees (for example objs/addon/ndk).
# Materialize any such symlink at the same relative path so CMake keeps using
# the exact path from objs/Makefile without retaining a broken build-tree link.
materialize_nginx_tree_symlinks() {
    local relative_dir="$1" source_prefix="$nginx_source" destination_prefix="$nginx_dev"
    local component relative_prefix="" resolved_component
    local -a components=()
    IFS='/' read -r -a components <<< "$relative_dir"
    for component in "${components[@]}"; do
        [ -n "$component" ] || continue
        source_prefix="$source_prefix/$component"
        destination_prefix="$destination_prefix/$component"
        relative_prefix="${relative_prefix:+$relative_prefix/}$component"
        if [ -L "$source_prefix" ]; then
            resolved_component="$(realpath -e "$source_prefix")" || die "NGINX addon symlink does not resolve: $source_prefix"
            if [[ "$resolved_component" != "$nginx_source/"* ]]; then
                [ -d "$resolved_component" ] || die "NGINX addon include symlink is not a directory: $source_prefix -> $resolved_component"
                if [ -L "$destination_prefix" ]; then
                    rm -f "$destination_prefix"
                elif [ -e "$destination_prefix" ]; then
                    rm -rf "$destination_prefix"
                fi
                log "Materializing relocated NGINX include symlink: $relative_prefix"
                copy_nginx_include_dir "$resolved_component" "$relative_prefix"
            fi
        fi
    done
}

for include_path in $all_incs_raw; do
    [ -n "$include_path" ] || continue
    if [[ "$include_path" == "$nginx_source/"* ]]; then
        include_entry="${include_path#"$nginx_source"/}"
        resolved_include="$(realpath -e "$include_path")" || die "NGINX source include path does not resolve: $include_path"
        if [[ "$resolved_include" != "$nginx_source/"* ]]; then
            materialize_nginx_tree_symlinks "$include_entry"
        fi
    elif [[ "$include_path" == "$openresty_src/"* ]]; then
        include_entry="external/openresty/${include_path#"$openresty_src"/}"
        copy_nginx_include_dir "$include_path" "$include_entry"
    elif [[ "$include_path" == "$zlib_src" || "$include_path" == "$zlib_src/"* ]]; then
        include_entry="external/forge-work/${include_path#"$WORK"/}"
        copy_nginx_include_dir "$include_path" "$include_entry"
    elif [[ "$include_path" == "$WORK/"* ]]; then
        include_entry="external/forge-work/${include_path#"$WORK"/}"
        copy_nginx_include_dir "$include_path" "$include_entry"
    elif [[ "$include_path" == "$PREFIX/"* || "$include_path" == /usr/include* || "$include_path" == /usr/local/include* ]]; then
        include_entry="$include_path"
    elif [[ "$include_path" == /* ]]; then
        die "Unclassified absolute NGINX include path: $include_path"
    else
        source_include="$nginx_source/$include_path"
        if [ -e "$source_include" ] || [ -L "$source_include" ]; then
            resolved_include="$(realpath -e "$source_include")" || die "Relative NGINX include path does not resolve: $include_path"
        else
            # NGINX's generated ALL_INCS can contain declared addon include
            # directories that were never created by its build (for example
            # objs/addon/ndk). Preserve these in-tree search paths as empty
            # directories; the compiler accepts -I for an empty include dir.
            resolved_include="$(realpath -m "$source_include")"
        fi
        if [[ "$resolved_include" == "$nginx_source/"* ]]; then
            include_entry="$include_path"
            if [ ! -e "$source_include" ] && [ ! -L "$source_include" ]; then
                mkdir -p "$nginx_dev/$include_entry"
                log "Preserving declared but absent NGINX include directory: $include_entry"
            fi
        elif [[ "$resolved_include" == "$openresty_src/"* ]]; then
            include_entry="external/openresty/${resolved_include#"$openresty_src"/}"
            log "Vendoring NGINX relative include path $include_path -> $include_entry"
            copy_nginx_include_dir "$resolved_include" "$include_entry"
        elif [[ "$resolved_include" == "$WORK/"* ]]; then
            include_entry="external/forge-work/${resolved_include#"$WORK"/}"
            log "Vendoring NGINX relative include path $include_path -> $include_entry"
            copy_nginx_include_dir "$resolved_include" "$include_entry"
        elif [[ "$resolved_include" == "$PREFIX/"* || "$resolved_include" == /usr/include* || "$resolved_include" == /usr/local/include* ]]; then
            include_entry="$resolved_include"
        else
            die "Unclassified relative NGINX include path: $include_path -> $resolved_include"
        fi
    fi
    printf '%s\n' "$include_entry" >> "$nginx_dev/include_paths.mk"
done

awk '!seen[$0]++' "$nginx_dev/include_paths.mk" > "$nginx_dev/include_paths.mk.sorted"
mv "$nginx_dev/include_paths.mk.sorted" "$nginx_dev/include_paths.mk"
test -s "$nginx_dev/include_paths.mk"
grep -Fx 'src/core' "$nginx_dev/include_paths.mk"
grep -Fx 'objs' "$nginx_dev/include_paths.mk"
grep -Fx 'objs/addon/ndk' "$nginx_dev/include_paths.mk"
grep -Fx 'external/forge-work/apisix-nginx-module/src/meta' "$nginx_dev/include_paths.mk"
[ -d "$nginx_dev/objs/addon/ndk" ] || die "Declared NGINX addon include directory was not preserved: objs/addon/ndk"
[ -d "$nginx_dev/external/forge-work/apisix-nginx-module/src/meta" ] || \
    die "APISIX NGINX module metadata include directory was not vendored into the development interface"
if grep -Eq '^/tmp/' "$nginx_dev/include_paths.mk"; then
    grep -nE '^/tmp/' "$nginx_dev/include_paths.mk" >&2 || true
    die "Temporary build paths leaked into the exported NGINX include manifest"
fi

while IFS= read -r include_entry; do
    case "$include_entry" in
        /*)
            [ -d "$include_entry" ] || die "Absolute NGINX include directory is missing: $include_entry"
            ;;
        *)
            [ -d "$nginx_dev/$include_entry" ] || die "Vendored NGINX include directory is missing: $include_entry (expected $nginx_dev/$include_entry)"
            ;;
    esac
done < "$nginx_dev/include_paths.mk"
log "Validated all $(wc -l < "$nginx_dev/include_paths.mk" | tr -d ' ') NGINX include directories and found no leaked temporary paths"

nginx_source_directory="$(basename "$nginx_source")"
nginx_include_path_count="$(wc -l < "$nginx_dev/include_paths.mk" | tr -d ' ')"
nginx_include_paths_sha256="$(sha256sum "$nginx_dev/include_paths.mk" | awk '{print $1}')"
nginx_cc_flags_sha256="$(sha256sum "$nginx_dev/cc_flags.mk" | awk '{print $1}')"
nginx_source_commit="$(field '.source.commit')"
nginx_release_commit="$(field '.runtimeRelease.commit')"
nginx_core_version="$(field '.runtimeRelease.nginxCoreVersion')"
jq -n \
    --arg source_directory "$nginx_source_directory" \
    --arg openresty_commit "$nginx_source_commit" \
    --arg runtime_release_commit "$nginx_release_commit" \
    --arg nginx_core_version "$nginx_core_version" \
    --arg include_path_count "$nginx_include_path_count" \
    --arg include_paths_sha256 "$nginx_include_paths_sha256" \
    --arg cc_flags_sha256 "$nginx_cc_flags_sha256" \
    '{
      schemaVersion: 1,
      sourceDirectory: $source_directory,
      openrestySourceCommit: $openresty_commit,
      runtimeReleaseCommit: $runtime_release_commit,
      nginxCoreVersion: $nginx_core_version,
      includePathCount: ($include_path_count|tonumber),
      includePathsSha256: $include_paths_sha256,
      ccFlagsSha256: $cc_flags_sha256,
      externalBuildInputs: [
        "/usr/local/openresty/openssl3/include",
        "/usr/local/openresty/pcre2/include",
        "external/forge-work/zlib-1.4"
      ]
    }' > "$nginx_dev/build-interface.json"
cp "$LOCK" "$development/usr/share/forge/apisix-runtime/source.lock"
cp "$openresty_src/COPYRIGHT" /opt/forge/licenses/openresty/COPYRIGHT

for source_dir in "$WORK/mod_dubbo" "$WORK/ngx_multi_upstream_module" "$WORK/apisix-nginx-module" "$WORK/wasm-nginx-module" "$WORK/lua-var-nginx-module" "$WORK/lua-resty-events" "$WORK/ngx_http_ffi_client" "$WORK/lua-resty-limit-traffic" "$WORK/wasmtime"; do
    license_dir="/opt/forge/licenses/$(basename "$source_dir")"
    mkdir -p "$license_dir"
    find "$source_dir" -maxdepth 2 -type f \( -iname 'LICENSE' -o -iname 'LICENSE.*' -o -iname 'COPYING' -o -iname 'COPYING.*' \) -exec cp -a {} "$license_dir/" \; || true
done

compiler="$(cc --version | sed -n '1p')"
rustc_version="$(rustc --version)"
cargo_version="$(cargo --version)"
jq --arg compiler "$compiler" --arg rustc "$rustc_version" --arg cargo "$cargo_version" \
   --arg cpu "$CPU_TARGET" --arg jobs "$JOBS" --arg cc "$cc_opt" --arg ld "$ld_opt" \
   --arg nginx_source_directory "$nginx_source_directory" \
   --arg nginx_source_commit "$nginx_source_commit" \
   --arg nginx_release_commit "$nginx_release_commit" \
   --arg nginx_core_version "$nginx_core_version" \
   --arg nginx_include_path_count "$nginx_include_path_count" \
   --arg nginx_include_paths_sha256 "$nginx_include_paths_sha256" \
   --arg nginx_cc_flags_sha256 "$nginx_cc_flags_sha256" \
   '. + {
      build: (.build + {compiler: $compiler, rustc: $rustc, cargo: $cargo, cpuTarget: $cpu, jobs: ($jobs|tonumber), ccOptions: $cc, ldOptions: $ld, testsRun: true}),
      developmentInterfaces: {
        nginxDynamicModule: {
          path: "/usr/local/openresty/nginx-src",
          sourceDirectory: $nginx_source_directory,
          openrestySourceCommit: $nginx_source_commit,
          runtimeReleaseCommit: $nginx_release_commit,
          nginxCoreVersion: $nginx_core_version,
          includePathCount: ($nginx_include_path_count|tonumber),
          includePathsSha256: $nginx_include_paths_sha256,
          ccFlagsSha256: $nginx_cc_flags_sha256,
          providers: ["openssl-3", "pcre2-shared", "zlib-shared"]
        }
      }
   }' \
   "$LOCK" > /opt/forge/metadata.json
cp "$LOCK" /opt/forge/source.lock

log "APISIX Runtime 1.4.3 OpenResty artifact build and smoke tests passed"
