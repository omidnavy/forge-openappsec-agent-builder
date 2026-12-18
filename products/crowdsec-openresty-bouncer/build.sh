#!/usr/bin/env bash
set -Eeuo pipefail

LOCK=/usr/share/forge/source.lock
WORK=/tmp/forge-crowdsec-openresty-bouncer
OR_PREFIX=/usr/local/openresty
RUNTIME=/opt/forge/artifacts/runtime
DEVELOPMENT=/opt/forge/artifacts/development
JOBS=${BUILD_JOBS:-4}
CPU_TARGET=${CPU_TARGET:-generic}

log() { printf '[forge-crowdsec-openresty-bouncer] %s\n' "$*"; }
die() { printf '[forge-crowdsec-openresty-bouncer] ERROR: %s\n' "$*" >&2; exit 1; }
field() { jq -er "$1" "$LOCK"; }

case "$CPU_TARGET" in
    generic) ;;
    *) die "Unsupported CPU_TARGET: $CPU_TARGET" ;;
esac
case "$JOBS" in ''|*[!0-9]*) die "BUILD_JOBS must be a positive integer" ;; esac
test "$JOBS" -gt 0

test -x "$OR_PREFIX/nginx/sbin/nginx"
test -x "$OR_PREFIX/luajit/bin/luajit"
test -s "$OR_PREFIX/luajit/bin/luajit"

RUNTIME_LOCK=/usr/share/forge/apisix-runtime-source.lock
jq -e '
    .product == "apisix-runtime"
    and .version == "1.4.3"
    and .source.commit == "265baf62de60397452f306d61b168ab2c1809d41"
    and .runtimeRelease.commit == "a582dc4dd467732119f35a05a5ee40b406897b98"
    and .runtimeRelease.nginxCoreVersion == "1.31.9"
' "$RUNTIME_LOCK" >/dev/null
RUNTIME_OPENRESTY_COMMIT="$(jq -er '.source.commit' "$RUNTIME_LOCK")"
RUNTIME_RELEASE_COMMIT="$(jq -er '.runtimeRelease.commit' "$RUNTIME_LOCK")"
RUNTIME_NGINX_VERSION="$(jq -er '.runtimeRelease.nginxCoreVersion' "$RUNTIME_LOCK")"
RUNTIME_LOCK_SHA256="$(sha256sum "$RUNTIME_LOCK" | awk '{print $1}')"

BOUNCER_REPO="$(field '.source.repository')"
BOUNCER_COMMIT="$(field '.source.commit')"
BOUNCER_VERSION="$(field '.version')"
LUA_REPO="$(field '.luaBouncer.repository')"
LUA_TAG="$(field '.luaBouncer.tag')"
LUA_COMMIT="$(field '.luaBouncer.commit')"
HTTP_REPO="$(field '.luaRestyHttp.repository')"
HTTP_TAG="$(field '.luaRestyHttp.tag')"
HTTP_COMMIT="$(field '.luaRestyHttp.commit')"

clone_exact() {
    local repository="$1" ref="$2" commit="$3" destination="$4"
    rm -rf "$destination"
    mkdir -p "$destination"
    git -C "$destination" init --quiet
    git -C "$destination" remote add origin "$repository"
    git -C "$destination" fetch --quiet --depth=1 origin "$ref"
    git -C "$destination" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$destination" rev-parse HEAD)" = "$commit"
}

log "Fetching the exact CrowdSec OpenResty Bouncer source commit"
# Fetch the immutable commit recorded in source.lock, not the moving main branch.
clone_exact "$BOUNCER_REPO" "$BOUNCER_COMMIT" "$BOUNCER_COMMIT" "$WORK/bouncer"

log "Fetching lua-cs-bouncer $LUA_TAG and verifying its immutable commit"
clone_exact "$LUA_REPO" "refs/tags/$LUA_TAG" "$LUA_COMMIT" "$WORK/lua-bouncer"

log "Verifying the vendored lua-resty-http copy against its pinned upstream source"
clone_exact "$HTTP_REPO" "refs/tags/$HTTP_TAG" "$HTTP_COMMIT" "$WORK/lua-resty-http"
grep -Fx "lua-resty-http https://github.com/ledgetech/lua-resty-http $HTTP_TAG $HTTP_COMMIT" "$WORK/bouncer/vendor/vendor.conf"
diff -ru "$WORK/lua-resty-http/lib" "$WORK/bouncer/vendor/lua-resty-http/lib"
cmp "$WORK/lua-resty-http/LICENSE" "$WORK/bouncer/vendor/lua-resty-http/LICENSE"

test -s "$WORK/bouncer/LICENSE"
test -s "$WORK/lua-bouncer/LICENSE"
test -s "$WORK/lua-bouncer/config_example.conf"
test -s "$WORK/bouncer/openresty/crowdsec_openresty.conf"
grep -Fq "crowdsec-openresty-bouncer/v$BOUNCER_VERSION" "$WORK/bouncer/openresty/crowdsec_openresty.conf"

log "Staging the Lua bouncer and its pinned pure-Lua HTTP client"
mkdir -p \
    "$RUNTIME/usr/local/openresty/lualib" \
    "$RUNTIME/usr/local/openresty/lualib/plugins/crowdsec" \
    "$RUNTIME/usr/local/openresty/nginx/conf/conf.d" \
    "$RUNTIME/etc/crowdsec/bouncers" \
    "$RUNTIME/var/lib/crowdsec/lua/templates" \
    "$RUNTIME/etc/ssl/certs" \
    "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer" \
    /opt/forge/licenses/crowdsec-openresty-bouncer/third-party

cp -a "$WORK/lua-bouncer/lib/." "$RUNTIME/usr/local/openresty/lualib/"
cp -a "$WORK/bouncer/vendor/lua-resty-http/lib/." "$RUNTIME/usr/local/openresty/lualib/plugins/crowdsec/"
cp -a "$WORK/lua-bouncer/templates/." "$RUNTIME/var/lib/crowdsec/lua/templates/"
install -m 0644 /etc/ssl/certs/ca-certificates.crt "$RUNTIME/etc/ssl/certs/ca-certificates.crt"

# The reference overlay is deliberately disabled until a real LAPI URL and
# runtime-managed bouncer credential are supplied. Never generate credentials
# while building or packaging this artifact.
sed \
    -e 's/^ENABLED=true$/ENABLED=false/' \
    -e 's/^API_URL=.*/API_URL=/' \
    -e 's/^API_KEY=.*/API_KEY=/' \
    "$WORK/lua-bouncer/config_example.conf" \
    > "$RUNTIME/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf"
grep -Fx 'ENABLED=false' "$RUNTIME/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf"
grep -Fx 'API_URL=' "$RUNTIME/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf"
grep -Fx 'API_KEY=' "$RUNTIME/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf"

# Replace only the upstream CA-bundle placeholder; keep the rest of the
# upstream OpenResty integration fragment byte-for-byte.
sed 's|${SSL_CERTS_PATH}|/etc/ssl/certs/ca-certificates.crt|g' \
    "$WORK/bouncer/openresty/crowdsec_openresty.conf" \
    > "$RUNTIME/usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf"

# Keep the exact upstream sources and vendor manifest in the development interface.
cp -a "$WORK/bouncer" "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-bouncer"
cp -a "$WORK/lua-bouncer" "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-lua-bouncer"
cp -a "$WORK/lua-resty-http" "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-lua-resty-http"
rm -rf \
    "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-bouncer/.git" \
    "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-lua-bouncer/.git" \
    "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/upstream-lua-resty-http/.git"
cp "$LOCK" "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/source.lock"
cp "$RUNTIME_LOCK" "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/apisix-runtime-source.lock"
cp /usr/share/forge/apisix-runtime-metadata.json "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/apisix-runtime-metadata.json"
cp /usr/share/forge/README.crowdsec-openresty-bouncer "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/README.md"
cp -a /usr/share/forge/tests "$DEVELOPMENT/usr/share/forge/crowdsec-openresty-bouncer/"

install -m 0644 "$WORK/bouncer/LICENSE" /opt/forge/licenses/crowdsec-openresty-bouncer/LICENSE
install -m 0644 "$WORK/lua-bouncer/LICENSE" /opt/forge/licenses/crowdsec-openresty-bouncer/third-party/lua-cs-bouncer-LICENSE
install -m 0644 "$WORK/lua-resty-http/LICENSE" /opt/forge/licenses/crowdsec-openresty-bouncer/third-party/lua-resty-http-LICENSE

log "Checking every staged Lua source with the exact OpenResty LuaJIT compiler"
while IFS= read -r -d '' lua_file; do
    "$OR_PREFIX/luajit/bin/luajit" -b "$lua_file" /tmp/forge-crowdsec-openresty-bouncer.luac
done < <(find "$RUNTIME/usr/local/openresty/lualib" -type f -name '*.lua' -print0)
rm -f /tmp/forge-crowdsec-openresty-bouncer.luac

log "Overlaying the staged files into the exact OpenResty runtime for integration tests"
cp -a "$RUNTIME/usr/local/openresty/lualib/." "$OR_PREFIX/lualib/"
mkdir -p "$OR_PREFIX/nginx/conf/conf.d" /etc/crowdsec/bouncers /var/lib/crowdsec/lua/templates
cp "$RUNTIME/usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf" "$OR_PREFIX/nginx/conf/conf.d/"
cp -a "$RUNTIME/var/lib/crowdsec/lua/templates/." /var/lib/crowdsec/lua/templates/
cp "$RUNTIME/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf" /etc/crowdsec/bouncers/

export LD_LIBRARY_PATH="$OR_PREFIX/openssl3/lib:$OR_PREFIX/pcre2/lib:$OR_PREFIX/brotli/lib:$OR_PREFIX/zlib/lib:$OR_PREFIX/luajit/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
"$OR_PREFIX/nginx/sbin/nginx" -V 2>&1 | grep -F "nginx version:"

log "Running live-mode bouncer integration test against a local mock LAPI"
bash /usr/share/forge/tests/integration.sh

compiler="$("$OR_PREFIX/luajit/bin/luajit" -v 2>&1 | sed -n '1p')"
ca_bundle_sha256="$(sha256sum "$RUNTIME/etc/ssl/certs/ca-certificates.crt" | awk '{print $1}')"
jq -n \
    --arg product "crowdsec-openresty-bouncer" \
    --arg version "$BOUNCER_VERSION" \
    --arg bouncer_commit "$BOUNCER_COMMIT" \
    --arg lua_commit "$LUA_COMMIT" \
    --arg http_commit "$HTTP_COMMIT" \
    --arg compiler "$compiler" \
    --arg ca_bundle_sha256 "$ca_bundle_sha256" \
    --arg runtime_openresty_commit "$RUNTIME_OPENRESTY_COMMIT" \
    --arg runtime_release_commit "$RUNTIME_RELEASE_COMMIT" \
    --arg runtime_nginx_version "$RUNTIME_NGINX_VERSION" \
    --arg runtime_lock_sha256 "$RUNTIME_LOCK_SHA256" \
    --arg cpu "$CPU_TARGET" \
    '{
      schemaVersion: 1,
      product: $product,
      version: $version,
      source: {
        repository: "https://github.com/crowdsecurity/cs-openresty-bouncer",
        commit: $bouncer_commit,
        luaBouncerCommit: $lua_commit,
        luaRestyHttpCommit: $http_commit
      },
      target: {platform: "linux/amd64", cpuTarget: $cpu, architecture: "amd64"},
      dependencies: {
        runtime: "APISIX Runtime 1.4.3",
        lua: "OpenResty LuaJIT 2.1 / Lua 5.1 ABI",
        luaRestyHttp: "0.18.0 (pure Lua, vendored)"
      },
      build: {
        compiler: $compiler,
        caBundleSha256: $ca_bundle_sha256,
        nativeCompilation: false,
        testsRun: true,
        testsMode: "LuaJIT bytecode parse + NGINX config + live LAPI mock integration",
        generatedCredentials: false
      },
      artifactInterfaces: {
        runtime: "/opt/forge/artifacts/runtime",
        development: "/opt/forge/artifacts/development"
      },
      runtime: {
        product: "apisix-runtime",
        version: "1.4.3",
        openrestySourceCommit: $runtime_openresty_commit,
        runtimeReleaseCommit: $runtime_release_commit,
        nginxCoreVersion: $runtime_nginx_version,
        sourceLockSha256: $runtime_lock_sha256,
        config: "/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf",
        caCertificates: "/etc/ssl/certs/ca-certificates.crt",
        nginxConfigFragment: "/usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf",
        enabledByDefault: false,
        appsecEnabledByDefault: false
      }
    }' > /opt/forge/metadata.json

cp "$LOCK" /opt/forge/source.lock
log "CrowdSec OpenResty Bouncer $BOUNCER_VERSION artifact and integration tests passed"
