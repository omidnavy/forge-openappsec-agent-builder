#!/usr/bin/env bash
set -Eeuo pipefail

LOCK=/usr/share/forge/source.lock
WORK=/tmp/forge-apisix
OR_PREFIX=/usr/local/openresty
APP_PREFIX=/usr/local/apisix
DEPS_PREFIX="$APP_PREFIX/deps"
DEV_PREFIX=/opt/forge/apisix-dev
LUAJIT_INCLUDE="$DEV_PREFIX/luajit/include"
OPENSSL_INCLUDE="$DEV_PREFIX/openssl3/include"
PCRE2_INCLUDE="$DEV_PREFIX/pcre2/include"
BROTLI_PREFIX="$OR_PREFIX/brotli"
ZLIB_PREFIX="$OR_PREFIX/zlib"
BROTLI_INCLUDE="$DEV_PREFIX/brotli/include"
ZLIB_INCLUDE="$DEV_PREFIX/zlib/include"
JOBS=${BUILD_JOBS:-4}
CPU_TARGET=${CPU_TARGET:-generic}

log() { printf '[forge-apisix] %s\n' "$*"; }
die() { printf '[forge-apisix] ERROR: %s\n' "$*" >&2; exit 1; }
field() { jq -er "$1" "$LOCK"; }

clone_commit() {
    local repository="$1" tag="$2" commit="$3" destination="$4"
    rm -rf "$destination"
    git clone --quiet --filter=blob:none --no-checkout "$repository" "$destination"
    git -C "$destination" fetch --quiet --depth=1 origin "$tag"
    git -C "$destination" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$destination" rev-parse HEAD)" = "$commit"
}

case "$CPU_TARGET" in
    generic) cpu_flags="-march=x86-64 -mtune=generic" ;;
    *) die "Unsupported CPU_TARGET: $CPU_TARGET" ;;
esac
case "$JOBS" in ''|*[!0-9]*) die "BUILD_JOBS must be a positive integer" ;; esac
test "$JOBS" -gt 0

snapshot="${DEBIAN_SNAPSHOT:-20261209T000000Z}"

test -x "$OR_PREFIX/luajit/bin/luajit"
test -x "$OR_PREFIX/bin/openresty"
test -s "$LUAJIT_INCLUDE/luajit-2.1/lua.h"
test -s "$OPENSSL_INCLUDE/openssl/ssl.h"
test -s "$PCRE2_INCLUDE/pcre2.h"
test -s "$BROTLI_INCLUDE/brotli/encode.h"
test -s "$ZLIB_INCLUDE/zlib.h"

log "Installing source-build tools and native LuaRocks prerequisites from Debian snapshot $snapshot"
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*
printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s/\nSuites: trixie trixie-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\nCheck-Valid-Until: no\n' "$snapshot" > /etc/apt/sources.list.d/debian-snapshot.sources
printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian-security/%s/\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\nCheck-Valid-Until: no\n' "$snapshot" > /etc/apt/sources.list.d/debian-security-snapshot.sources
apt-get -o Acquire::Check-Valid-Until=false update
apt-get install -y --no-install-recommends \
    autoconf automake build-essential ca-certificates cmake curl file git gawk jq libldap2-dev \
    libtool libtool-bin libxml2-dev libxslt1-dev libyaml-dev make pkg-config perl unzip wget
ln -sf /usr/bin/gawk /usr/local/bin/awk
rm -rf /var/lib/apt/lists/*

# jq is a pinned build prerequisite; parse the product lock only after it is installed.
apisix_commit="$(field '.source.commit')"
apisix_tag="$(field '.source.tag')"
apisix_repo="$(field '.source.repository')"
luarocks_commit="$(field '.dependencies.luarocks.commit')"
luarocks_tag="$(field '.dependencies.luarocks.tag')"
luarocks_repo="$(field '.dependencies.luarocks.repository')"

log "Fetching and verifying Apache APISIX $apisix_tag"
clone_commit "$apisix_repo" "$apisix_tag" "$apisix_commit" "$WORK/source"
grep -Fx 'APISIX_RUNTIME=1.4.3' "$WORK/source/.requirements"
test -s "$WORK/source/apisix-master-0.rockspec"
test -s "$WORK/source/LICENSE"
test -s "$WORK/source/NOTICE"

xmlsec_commit="$(field '.dependencies.xmlsec.commit')"
xmlsec_tag="$(field '.dependencies.xmlsec.tag')"
xmlsec_repo="$(field '.dependencies.xmlsec.repository')"
log "Preparing pinned API7 XMLSec $xmlsec_tag source for lua-resty-saml"
clone_commit "$xmlsec_repo" "$xmlsec_tag" "$xmlsec_commit" "$WORK/xmlsec-source"
rm -rf "$WORK/xmlsec1-1.2.28"
cp -a "$WORK/xmlsec-source" "$WORK/xmlsec1-1.2.28"
rm -rf "$WORK/xmlsec1-1.2.28/.git"
(
    cd "$WORK/xmlsec1-1.2.28"
    libtoolize --copy --force
    aclocal --force -I m4
    autoheader --force
    autoconf --force
    automake --gnu --add-missing
    autoconf
    autoreconf -i
)
tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
    --pax-option=delete=atime,delete=ctime -cf - -C "$WORK" xmlsec1-1.2.28 | gzip -n \
    > "$WORK/xmlsec1-1.2.28.tar.gz"
xmlsec_archive_sha256="$(sha256sum "$WORK/xmlsec1-1.2.28.tar.gz" | awk '{print $1}')"

log "Building pinned LuaRocks 3.13.0 against the bundled OpenResty LuaJIT"
clone_commit "$luarocks_repo" "$luarocks_tag" "$luarocks_commit" "$WORK/luarocks"
git -C "$WORK/luarocks" apply --unidiff-zero /usr/share/forge/luarocks-dependency-trace.patch
(
    cd "$WORK/luarocks"
    ./configure \
        --prefix=/usr/local/luarocks \
        --rocks-tree="$DEPS_PREFIX" \
        --lua-version=5.1 \
        --with-lua="$OR_PREFIX/luajit" \
        --with-lua-bin="$OR_PREFIX/luajit/bin" \
        --with-lua-include="$LUAJIT_INCLUDE/luajit-2.1" \
        --with-lua-lib="$OR_PREFIX/luajit/lib" \
        --with-lua-interpreter=luajit
    make -j"$JOBS"
    make install
)
LUAROCKS=/usr/local/luarocks/bin/luarocks
test -x "$LUAROCKS"
"$LUAROCKS" --version | grep -F '3.13.0'

openssl_prefix="$OR_PREFIX/openssl3"
pcre_prefix="$OR_PREFIX/pcre2"
luajit_prefix="$OR_PREFIX/luajit"
export PATH="/opt/forge/bin:$OR_PREFIX/bin:$OR_PREFIX/nginx/sbin:$luajit_prefix/bin:/usr/local/luarocks/bin:$PATH"
export FORGE_XMLSEC_ARCHIVE="$WORK/xmlsec1-1.2.28.tar.gz"
export LD_LIBRARY_PATH="$openssl_prefix/lib:$pcre_prefix/lib:$BROTLI_PREFIX/lib:$ZLIB_PREFIX/lib:$luajit_prefix/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PKG_CONFIG_PATH="$DEV_PREFIX/openssl3/lib/pkgconfig:$DEV_PREFIX/pcre2/lib/pkgconfig:$DEV_PREFIX/brotli/lib/pkgconfig:$DEV_PREFIX/zlib/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export CFLAGS="-O3 -pipe -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $cpu_flags -I$LUAJIT_INCLUDE/luajit-2.1 -I$OPENSSL_INCLUDE -I$PCRE2_INCLUDE -I$BROTLI_INCLUDE -I$ZLIB_INCLUDE"
# Some third-party LuaRocks Makefiles replace CFLAGS instead of appending to it.
# GCC CPATH/LIBRARY_PATH keep the source-built zlib headers and libraries visible
# even when those Makefiles construct their own compiler command lines.
export CPATH="$ZLIB_INCLUDE${CPATH:+:$CPATH}"
export LIBRARY_PATH="$ZLIB_PREFIX/lib:$BROTLI_PREFIX/lib:$DEV_PREFIX/openssl3/lib${LIBRARY_PATH:+:$LIBRARY_PATH}"
export LDFLAGS="-L$DEV_PREFIX/openssl3/lib -L$BROTLI_PREFIX/lib -L$ZLIB_PREFIX/lib -Wl,-rpath,$openssl_prefix/lib:$BROTLI_PREFIX/lib:$ZLIB_PREFIX/lib -Wl,-z,relro -Wl,-z,now -Wl,--as-needed"
pkg-config --modversion zlib | grep -E '^1\.4([.]|$)'

# APISIX's pinned jsonschema rockspec depends on lrexlib-pcre (PCRE1), not
# lrexlib-pcre2. This compatibility library is EOL; build it privately for
# APISIX's CLI/schema-validation path while OpenResty itself continues to use PCRE2.
pcre1_prefix="$APP_PREFIX/pcre1"
pcre1_url="$(field '.dependencies.pcre1.sourceArchive')"
pcre1_sha256="$(field '.dependencies.pcre1.sha256')"
mkdir -p "$WORK"
curl -fsSL "$pcre1_url" -o "$WORK/pcre1.tar.gz"
printf '%s  %s\n' "$pcre1_sha256" "$WORK/pcre1.tar.gz" | sha256sum -c -
mkdir -p "$WORK/pcre1-source"
tar -xzf "$WORK/pcre1.tar.gz" -C "$WORK/pcre1-source" --strip-components=1
(
    cd "$WORK/pcre1-source"
    CFLAGS="$CFLAGS" ./configure --prefix="$pcre1_prefix" \
        --enable-jit --enable-unicode-properties --disable-static --disable-cpp
    make -j"$JOBS"
    make check
    make install
)
test -s "$pcre1_prefix/include/pcre.h"
test -s "$pcre1_prefix/lib/libpcre.so"
"$pcre1_prefix/bin/pcre-config" --version | awk '{print $1}' | grep -Fx "$(field '.dependencies.pcre1.version')"
export CFLAGS="$CFLAGS -I$pcre1_prefix/include"
export LDFLAGS="-L$pcre1_prefix/lib -Wl,-rpath,$pcre1_prefix/lib $LDFLAGS"
export LD_LIBRARY_PATH="$pcre1_prefix/lib:$LD_LIBRARY_PATH"

mkdir -p "$HOME/.luarocks"
cat > "$HOME/.luarocks/config-5.1.lua" <<EOF
variables = {
   LUA_DIR = "$luajit_prefix",
   LUA_INCDIR = "$LUAJIT_INCLUDE/luajit-2.1",
   LUA_BINDIR = "$luajit_prefix/bin",
   LUA_LIBDIR = "$luajit_prefix/lib",
   OPENSSL_DIR = "$DEV_PREFIX/openssl3",
   OPENSSL_INCDIR = "$OPENSSL_INCLUDE",
   OPENSSL_LIBDIR = "$DEV_PREFIX/openssl3/lib",
   YAML_DIR = "/usr",
   PCRE_DIR = "$pcre1_prefix",
   PCRE_INCDIR = "$pcre1_prefix/include",
   PCRE_LIBDIR = "$pcre1_prefix/lib",
   PCRE2_DIR = "$pcre_prefix",
   PCRE2_INCDIR = "$PCRE2_INCLUDE",
   PCRE2_LIBDIR = "$DEV_PREFIX/pcre2/lib"
}
EOF

log "Building APISIX against the OpenResty-provided LuaJIT VM"
mkdir -p "$APP_PREFIX" "$DEPS_PREFIX"
export FORGE_LUAROCKS_TRACE="$WORK/resolver-choices.tsv"
export FORGE_LUAROCKS_SOURCE_TRACE="$WORK/source-fetches.tsv"
: > "$FORGE_LUAROCKS_TRACE"
: > "$FORGE_LUAROCKS_SOURCE_TRACE"
(
    cd "$WORK/source"
    # The LuaRocks patch records exact choices at the resolver boundary.
    "$LUAROCKS" make --tree="$DEPS_PREFIX" apisix-master-0.rockspec
)
test -s "$APP_PREFIX/conf/config.yaml"
test -s "$DEPS_PREFIX/share/lua/5.1/apisix/cli/apisix.lua"
test -d "$DEPS_PREFIX/lib/lua/5.1"
"$LUAROCKS" list --tree="$DEPS_PREFIX" --porcelain > "$WORK/resolved-rocks.lock"
test -s "$WORK/resolved-rocks.lock"
test -s "$FORGE_LUAROCKS_TRACE"
test -s "$FORGE_LUAROCKS_SOURCE_TRACE"
"$OR_PREFIX/luajit/bin/luajit" /usr/share/forge/lock-rocks.lua "$DEPS_PREFIX" "$WORK/luarocks" "$apisix_commit" "$FORGE_LUAROCKS_TRACE" "$FORGE_LUAROCKS_SOURCE_TRACE" "$WORK/native-locks" > "$WORK/resolved-rocks.graph.json"
jq -e '
    .schemaVersion == 5
    and .kind == "resolved-dependency-graph"
    and (.rocks|length) > 0
    and (.resolver.edgeCount > 0)
    and (.sourceFetches|length) > 0
    and all(.sourceFetches[]; (.name|length)>0 and (.version|length)>0 and ((.kind == "git" and (.immutableCommit|length)==40) or (.kind == "archive" and (.archiveSha256|length)==64) or (.kind == "rock" and (.rockArchiveSha256|length)==64)))
    and (.resolver.events|length) == .resolver.edgeCount
    and (.resolver.installedParentEventCount + .resolver.supersededParentEventCount) == .resolver.edgeCount
    and all(.resolver.events[]; (.parent|length) > 0 and (.parentVersion|length) > 0 and (.selectedVersion|length) > 0 and (.parentPresentInFinalInventory|type) == "boolean" and (.selectedPresentInFinalInventory|type) == "boolean")
    and all(.rocks[]; ((.source.immutableCommit // .source.archiveSha256 // .source.rockArchiveSha256) != null) and (.rockspecSha256|length) == 64)
' "$WORK/resolved-rocks.graph.json" >/dev/null
test "$(jq '.rocks|length' "$WORK/resolved-rocks.graph.json")" -eq "$(wc -l < "$WORK/resolved-rocks.lock")"
test "$(find "$WORK/native-locks" -type f -name luarocks.lock | wc -l)" -eq "$(jq '.replay.rocks|length' "$WORK/resolved-rocks.graph.json")"
jq -e '
    .replay.sourceCount == (.replay.rocks|length)
    and .replay.finalInventoryCount == (.rocks|length)
    and .replay.transientSourceCount == (.replay.sourceCount - .replay.finalInventoryCount)
    and ([.replay.rocks[].order] == [range(1; (.replay.rocks|length) + 1)])
    and all(.replay.rocks[]; (.nativeLock|length)>0 and (.source.name|length)>0 and (.source.version|length)>0)
' "$WORK/resolved-rocks.graph.json" >/dev/null
while IFS= read -r -d '' native_lock; do
    NATIVE_LOCK_FILE="$native_lock" "$OR_PREFIX/luajit/bin/luajit" -e '
        local lock = assert(dofile(os.getenv("NATIVE_LOCK_FILE")))
        assert(type(lock.dependencies) == "table")
        assert(type(lock.build_dependencies) == "table")
        for _, group in ipairs({ lock.dependencies, lock.build_dependencies }) do
            for name, version in pairs(group) do
                assert(type(name) == "string" and name ~= "")
                assert(type(version) == "string" and version ~= "")
            end
        end
    ' "$native_lock"
done < <(find "$WORK/native-locks" -type f -name luarocks.lock -print0)

log "Staging all immutable LuaRocks source inputs for the network-disabled clean replay"
/usr/local/bin/forge-prepare-apisix-replay \
    "$WORK/resolved-rocks.graph.json" \
    "$WORK/source" \
    /opt/forge/replay-inputs
mkdir -p /opt/forge/replay-inputs/external
cp "$WORK/xmlsec1-1.2.28.tar.gz" /opt/forge/replay-inputs/external/

# resolved-rocks.lock is an inventory of every installed name/version pair.
# It is deliberately not called luarocks.lock: LuaRocks' native format cannot
# represent multiple installed versions of the same rock name.
export LUA_PATH="$DEPS_PREFIX/share/lua/5.1/?.lua;$DEPS_PREFIX/share/lua/5.1/?/init.lua;$OR_PREFIX/lualib/?.lua;$OR_PREFIX/lualib/?/init.lua;;"
export LUA_CPATH="$DEPS_PREFIX/lib/lua/5.1/?.so;;"
"$OR_PREFIX/luajit/bin/luajit" -e 'assert(require("bit")); assert(require("lfs")); assert(require("socket")); assert(require("ssl")); assert(require("lyaml")); local ffi=require("ffi"); assert(ffi.load("brotlienc")); assert(ffi.load("brotlidec")); assert(ffi.load("z")); print("APISIX LuaRocks and compression provider smoke passed")'

log "Assembling APISIX source, configuration and LuaRocks dependency tree"
mkdir -p "$APP_PREFIX" /opt/forge/artifacts/runtime/usr/local \
    /opt/forge/artifacts/development/usr/share/forge/apisix \
    /opt/forge/licenses/apisix /opt/forge/licenses/luarocks /opt/forge/licenses/lua-rocks
ln -s "$DEPS_PREFIX/share/lua/5.1/apisix" "$APP_PREFIX/apisix"
install -m 0644 "$WORK/source/apisix-master-0.rockspec" \
    /opt/forge/artifacts/development/usr/share/forge/apisix/apisix-master-0.rockspec
install -m 0644 "$WORK/resolved-rocks.lock" \
    /opt/forge/artifacts/development/usr/share/forge/apisix/resolved-rocks.lock
install -m 0644 "$WORK/source-fetches.tsv" \
    /opt/forge/artifacts/development/usr/share/forge/apisix/source-fetches.tsv
install -m 0644 "$WORK/resolved-rocks.graph.json" \
    /opt/forge/artifacts/development/usr/share/forge/apisix/resolved-rocks.graph.json
cp -a "$WORK/native-locks" /opt/forge/artifacts/development/usr/share/forge/apisix/locks
install -m 0644 "$WORK/source/LICENSE" /opt/forge/licenses/apisix/LICENSE
install -m 0644 "$WORK/source/NOTICE" /opt/forge/licenses/apisix/NOTICE
install -m 0644 "$WORK/luarocks/COPYING" /opt/forge/licenses/luarocks/COPYING
find "$DEPS_PREFIX" -type f \( -iname 'LICENSE' -o -iname 'LICENSE.*' -o -iname 'COPYING' -o -iname 'COPYING.*' \) \
    -exec cp --parents {} /opt/forge/licenses/lua-rocks/ \; || true

log "Creating a credential-free APISIX launcher"
mkdir -p /opt/forge/artifacts/runtime/usr/local/bin
cat > /opt/forge/artifacts/runtime/usr/local/bin/apisix <<'APISIX_LAUNCHER'
#!/bin/sh
set -eu
APISIX_HOME="${APISIX_HOME:-/usr/local/apisix}"
OPENRESTY_PREFIX="${OPENRESTY_PREFIX:-/usr/local/openresty}"
export PATH="$OPENRESTY_PREFIX/bin:$OPENRESTY_PREFIX/luajit/bin:$OPENRESTY_PREFIX/nginx/sbin:$PATH"
export LUA_PATH="$APISIX_HOME/?.lua;$APISIX_HOME/?/init.lua;$APISIX_HOME/deps/share/lua/5.1/?.lua;$APISIX_HOME/deps/share/lua/5.1/?/init.lua;$OPENRESTY_PREFIX/lualib/?.lua;$OPENRESTY_PREFIX/lualib/?/init.lua;;"
export LUA_CPATH="$APISIX_HOME/deps/lib/lua/5.1/?.so;$OPENRESTY_PREFIX/luajit/lib/lua/5.1/?.so;;"
export LD_LIBRARY_PATH="$OPENRESTY_PREFIX/openssl3/lib:$OPENRESTY_PREFIX/pcre2/lib:$OPENRESTY_PREFIX/brotli/lib:$OPENRESTY_PREFIX/zlib/lib:$OPENRESTY_PREFIX/wasmtime-c-api/lib:$OPENRESTY_PREFIX/luajit/lib:$APISIX_HOME/pcre1/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
cd "$APISIX_HOME"
exec "$OPENRESTY_PREFIX/luajit/bin/luajit" ./apisix/cli/apisix.lua "$@"
APISIX_LAUNCHER
chmod 0755 /opt/forge/artifacts/runtime/usr/local/bin/apisix

log "Testing APISIX CLI, Lua modules and generated NGINX configuration without persisting credentials"
test_home="$WORK/test-home"
mkdir -p "$test_home/logs"
cp -a "$APP_PREFIX/conf" "$APP_PREFIX/deps" "$test_home/"
ln -s "$test_home/deps/share/lua/5.1/apisix" "$test_home/apisix"
sed -i "s/key: ''/key: 'forge-build-only-token'/" "$test_home/conf/config.yaml"
APISIX_HOME="$test_home" /opt/forge/artifacts/runtime/usr/local/bin/apisix version | grep -Fx '3.21.0'
APISIX_HOME="$test_home" /opt/forge/artifacts/runtime/usr/local/bin/apisix init
# APISIX init may recreate its runtime directories; ensure NGINX log/PID paths exist for config validation.
mkdir -p "$test_home/logs"
APISIX_HOME="$test_home" /opt/forge/artifacts/runtime/usr/local/bin/apisix test

log "Collecting the OpenResty runtime and APISIX application artifact"
runtime=/opt/forge/artifacts/runtime
development=/opt/forge/artifacts/development
mkdir -p "$runtime/usr/local" "$runtime/etc/ssl/certs" "$runtime/usr/lib"
cp -a "$OR_PREFIX" "$runtime/usr/local/"
cp -a "$APP_PREFIX" "$runtime/usr/local/"
if [ -s /etc/ssl/certs/ca-certificates.crt ]; then
    cp -a /etc/ssl/certs/ca-certificates.crt "$runtime/etc/ssl/certs/"
fi

log "Collecting non-glibc shared-library closure for native Lua rocks"
: > "$WORK/runtime-libraries.txt"
: > "$WORK/ldd-all.txt"
while IFS= read -r -d '' module; do
    ldd "$module" >> "$WORK/ldd-all.txt" 2>&1 || { cat "$WORK/ldd-all.txt" >&2; die "ldd failed for $module"; }
done < <(find "$DEPS_PREFIX" -type f -name '*.so' -print0)
if grep -E 'not found|undefined symbol' "$WORK/ldd-all.txt"; then
    die "native Lua rock shared-library closure is incomplete"
fi
awk '/=> \// {print $3} /^\// {print $1}' "$WORK/ldd-all.txt" | sort -u > "$WORK/runtime-libraries.txt"
# LDAP is loaded through Lua FFI and does not appear in ELF DT_NEEDED.
for soname in libldap.so.2 liblber.so.2; do
    library="$(ldconfig -p | awk -v name="$soname" '$1 == name {print $NF; exit}')"
    test -n "$library" || die "required FFI library not found: $soname"
    printf '%s\n' "$library" >> "$WORK/runtime-libraries.txt"
done
sort -u "$WORK/runtime-libraries.txt" -o "$WORK/runtime-libraries.txt"
while IFS= read -r library; do
    [ -f "$library" ] || continue
    case "$library" in
        "$OR_PREFIX"/*) continue ;;
        */libc.so.*|*/libm.so.*|*/libpthread.so.*|*/libdl.so.*|*/librt.so.*|*/ld-linux-*.so.*|*/libresolv.so.*) continue ;;
    esac
    cp -a "$library" "$runtime/usr/lib/"
    resolved="$(readlink -f "$library" || true)"
    if [ -n "$resolved" ] && [ -f "$resolved" ]; then cp -a "$resolved" "$runtime/usr/lib/"; fi
done < "$WORK/runtime-libraries.txt"
install -m 0644 "$WORK/runtime-libraries.txt" "$development/usr/share/forge/apisix/runtime-libraries.txt"

compiler="$(cc --version | sed -n '1p')"
jq --arg compiler "$compiler" --arg cpu "$CPU_TARGET" --arg jobs "$JOBS" \
   --arg snapshot "$snapshot" --arg xmlsecCommit "$xmlsec_commit" \
   --arg xmlsecSha "$xmlsec_archive_sha256" --arg autoconfVersion "$(autoconf --version | sed -n '1p')" \
   --arg automakeVersion "$(automake --version | sed -n '1p')" --arg libtoolVersion "$(libtoolize --version | sed -n '1p')" \
   --rawfile rocks "$WORK/resolved-rocks.lock" --slurpfile graph "$WORK/resolved-rocks.graph.json" \
   '. + {build: (.build + {compiler: $compiler, cpuTarget: $cpu, jobs: ($jobs|tonumber), debianSnapshot: $snapshot, testsRun: true, externalBuildInputs: {xmlsec: {version:"1.2.28", repository:"https://github.com/api7/xmlsec-fork", commit:$xmlsecCommit, preparedArchiveSha256:$xmlsecSha, generators:{autoconf:$autoconfVersion, automake:$automakeVersion, libtoolize:$libtoolVersion}}}}), resolvedRocks: ($rocks|split("\\n")|map(select(length>0))), resolvedRockGraph: $graph[0]}' \
   "$LOCK" > /opt/forge/metadata.json
cp "$LOCK" /opt/forge/source.lock

log "Apache APISIX 3.21.0 application and LuaRocks artifact build passed"
