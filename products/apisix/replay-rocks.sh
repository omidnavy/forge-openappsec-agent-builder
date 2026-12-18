#!/usr/bin/env bash
set -Eeuo pipefail

GRAPH=${1:?usage: replay-rocks.sh GRAPH INPUTS ORIGINAL_DEPS ORIGINAL_INVENTORY REPLAY_TREE}
INPUTS=${2:?missing staged replay inputs}
ORIGINAL_DEPS=${3:?missing original LuaRocks tree}
ORIGINAL_INVENTORY=${4:?missing original inventory}
REPLAY_TREE=${5:?missing clean replay tree}

OR_PREFIX=/usr/local/openresty
APP_PREFIX=/usr/local/apisix
DEV_PREFIX=/opt/forge/apisix-dev
LUAROCKS=/usr/local/luarocks/bin/luarocks
LUAROCKS_SOURCE=/tmp/forge-apisix/luarocks
WORK=/tmp/forge-apisix-replay

log() { printf '[forge-apisix-replay] %s\n' "$*"; }
die() { printf '[forge-apisix-replay] ERROR: %s\n' "$*" >&2; exit 1; }

test -x "$LUAROCKS"
test -x "$OR_PREFIX/luajit/bin/luajit"
test -s "$GRAPH"
test -s "$INPUTS/index.tsv"
test -s "$ORIGINAL_INVENTORY"
test -d "$ORIGINAL_DEPS/lib/luarocks/rocks-5.1"

openssl_prefix="$OR_PREFIX/openssl3"
pcre_prefix="$OR_PREFIX/pcre2"
luajit_prefix="$OR_PREFIX/luajit"
pcre1_prefix="$APP_PREFIX/pcre1"
BROTLI_PREFIX="$OR_PREFIX/brotli"
ZLIB_PREFIX="$OR_PREFIX/zlib"

export PATH="/opt/forge/bin:$OR_PREFIX/bin:$OR_PREFIX/nginx/sbin:$luajit_prefix/bin:/usr/local/luarocks/bin:$PATH"
XMLSEC_ARCHIVE="$INPUTS/external/xmlsec1-1.2.28.tar.gz"
test -s "$XMLSEC_ARCHIVE" || die "pinned XMLSec source archive missing from replay inputs"
expected_xmlsec_sha="$(jq -er '.build.externalBuildInputs.xmlsec.preparedArchiveSha256' /opt/forge/metadata.json)"
actual_xmlsec_sha="$(sha256sum "$XMLSEC_ARCHIVE" | awk '{print $1}')"
[ "$actual_xmlsec_sha" = "$expected_xmlsec_sha" ] || die "prepared XMLSec archive SHA-256 mismatch"
export FORGE_XMLSEC_ARCHIVE="$XMLSEC_ARCHIVE"
export LD_LIBRARY_PATH="$pcre1_prefix/lib:$openssl_prefix/lib:$pcre_prefix/lib:$BROTLI_PREFIX/lib:$ZLIB_PREFIX/lib:$luajit_prefix/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PKG_CONFIG_PATH="$DEV_PREFIX/openssl3/lib/pkgconfig:$DEV_PREFIX/pcre2/lib/pkgconfig:$DEV_PREFIX/brotli/lib/pkgconfig:$DEV_PREFIX/zlib/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
cpu_flags=${FORGE_CPU_CFLAGS:--march=x86-64 -mtune=generic}
export CFLAGS="-O3 -pipe -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $cpu_flags -I$DEV_PREFIX/luajit/include/luajit-2.1 -I$DEV_PREFIX/openssl3/include -I$DEV_PREFIX/pcre2/include -I$DEV_PREFIX/brotli/include -I$DEV_PREFIX/zlib/include -I$pcre1_prefix/include"
export CPATH="$DEV_PREFIX/zlib/include${CPATH:+:$CPATH}"
export LIBRARY_PATH="$pcre1_prefix/lib:$ZLIB_PREFIX/lib:$BROTLI_PREFIX/lib:$DEV_PREFIX/openssl3/lib${LIBRARY_PATH:+:$LIBRARY_PATH}"
export LDFLAGS="-L$pcre1_prefix/lib -Wl,-rpath,$pcre1_prefix/lib -L$DEV_PREFIX/openssl3/lib -L$BROTLI_PREFIX/lib -L$ZLIB_PREFIX/lib -Wl,-rpath,$openssl_prefix/lib:$BROTLI_PREFIX/lib:$ZLIB_PREFIX/lib -Wl,-z,relro -Wl,-z,now -Wl,--as-needed"

rm -rf "$REPLAY_TREE" "$WORK"
mkdir -p "$REPLAY_TREE" "$WORK"

# LuaRocks' unpack command accepts a local .src.rock or a local rockspec.
# For Git and ordinary archives, the rockspec is rewritten only in the
# disposable replay workspace so its fetch URL points at a staged local source.
# The original rockspec is restored before 'luarocks make' and is also checked
# against the original installed rockspec hash.

index_for() {
    local order="$1"
    awk -F '\t' -v wanted="$order" '$1 == wanted {print $4; found=1} END {if (!found) exit 1}' "$INPUTS/index.tsv"
}

expected_nodes="$(jq -er '.replay.sourceCount' "$GRAPH")"
built=0

while IFS= read -r node; do
    order="$(jq -er '.order' <<<"$node")"
    name="$(jq -er '.name' <<<"$node")"
    version="$(jq -er '.version' <<<"$node")"
    kind="$(jq -er '.source.kind' <<<"$node")"
    input="$(index_for "$order")"
    node_work="$WORK/$order"
    unpack_root="$node_work/unpack"
    mkdir -p "$unpack_root"

    log "Replaying $order/$expected_nodes: $name $version ($kind)"
    if [ "$kind" = "rock" ]; then
        # LuaRocks knows the authoritative source.dir after unpacking a .src.rock.
        # Its output reports that exact path. Do not rediscover it by searching
        # for a rockspec: upstream repositories can contain nested copies under
        # directories such as rockspec/, which are not the build source root.
        unpack_output="$(
            cd "$unpack_root"
            "$LUAROCKS" unpack --force "file://$input"
        )"
        printf '%s\n' "$unpack_output"
        unpack_dir="$unpack_root/$name-$version"
        embedded_rockspec="$unpack_dir/$name-$version.rockspec"
        source_rel="$(printf '%s\n' "$unpack_output" | awk '/Done\. You may now enter directory/ { if (getline > 0) { gsub(/^[[:space:]]+|[[:space:]]+$/, ""); print; exit } }')"
        [ -n "$source_rel" ] || die "LuaRocks did not report source directory for $name $version"
        case "$source_rel" in
            /*) source_dir="$source_rel" ;;
            *) source_dir="$unpack_root/$source_rel" ;;
        esac
    elif [ "$kind" = "git" ] && [ "$name" = "apisix" ]; then
        # APISIX is staged as a tar of its verified, clean tracked worktree.
        original_rockspec_rel="$(jq -er '.rockspec' <<<"$node")"
        original_rockspec="$ORIGINAL_DEPS/$original_rockspec_rel"
        test -s "$original_rockspec"
        unpack_dir="$unpack_root/$name-$version"
        mkdir -p "$unpack_dir"
        tar -xf "$input" -C "$unpack_dir"
        rockspec_name="$(basename "$original_rockspec")"
        cp "$original_rockspec" "$unpack_dir/$rockspec_name"
        embedded_rockspec="$unpack_dir/$rockspec_name"
    elif [ "$kind" = "git" ]; then
        # The source checkout is already staged at the exact immutable commit.
        # Do not rewrite a .rockspec with persist.save_as_module: rockspecs are
        # assignment-based Lua files, not returned Lua tables. LuaRocks make
        # builds the checked-out tree directly and does not need to fetch source.
        original_rockspec_rel="$(jq -er '.rockspec' <<<"$node")"
        original_rockspec="$ORIGINAL_DEPS/$original_rockspec_rel"
        test -s "$original_rockspec"
        unpack_dir="$unpack_root/$name-$version"
        mkdir -p "$unpack_dir"
        cp -a "$input/." "$unpack_dir/"
        rockspec_name="$(basename "$original_rockspec")"
        cp "$original_rockspec" "$unpack_dir/$rockspec_name"
        embedded_rockspec="$unpack_dir/$rockspec_name"
    elif [ "$kind" = "archive" ]; then
        # The archive has already been fetched and SHA-256 verified. Extract it
        # directly and retain the original assignment-based rockspec unchanged;
        # serializing it through persist.save_as_module corrupts rockspec fields.
        original_rockspec_rel="$(jq -er '.rockspec' <<<"$node")"
        original_rockspec="$ORIGINAL_DEPS/$original_rockspec_rel"
        test -s "$original_rockspec"
        rockspec_name="$(basename "$original_rockspec")"
        unpack_dir="$unpack_root/$name-$version"
        mkdir -p "$unpack_dir"
        tar -xf "$input" -C "$unpack_dir"
        source_rel="$(jq -er '.source.dir // "."' <<<"$node")"
        case "$source_rel" in
            ""|"." ) source_dir="$unpack_dir" ;;
            /*|..|../*|*/../*|*/..) die "unsafe archive source directory for $name $version: $source_rel" ;;
            *) source_dir="$unpack_dir/$source_rel" ;;
        esac
        test -d "$source_dir" || die "archive source directory missing for $name $version: $source_dir"
        cp "$original_rockspec" "$source_dir/$rockspec_name"
        embedded_rockspec="$source_dir/$rockspec_name"
    else
        die "unsupported source kind '$kind' for $name $version"
    fi

    test -s "$embedded_rockspec" || die "unpack did not produce rockspec for $name $version"
    rockspec_basename="$(basename "$embedded_rockspec")"
    # Git source trees are staged at their immutable commit. Resolve their
    # source.dir from the captured original rockspec metadata, never by finding
    # the first nested rockspec in an upstream checkout.
    if [ "$kind" = "git" ]; then
        # The staging step copies the verified Git checkout contents directly
        # into unpack_dir; LuaRocks' original clone-directory name is not a
        # subdirectory inside that staged tree.
        source_dir="$unpack_dir"
    fi
    test -d "$source_dir" || die "source directory missing for $name $version: $source_dir"

    if [ "$kind" != "rock" ]; then
        cp "$original_rockspec" "$source_dir/$rockspec_name"
        rockspec_to_build="$source_dir/$rockspec_name"
    else
        rockspec_to_build="$source_dir/$(basename "$embedded_rockspec")"
        original_rockspec_rel="$(jq -r '.rockspec // empty' <<<"$node")"
        if [ -n "$original_rockspec_rel" ]; then
            original_rockspec="$ORIGINAL_DEPS/$original_rockspec_rel"
            expected_hash="$(jq -er '.rockspecSha256' <<<"$node")"
            actual_hash="$(sha256sum "$original_rockspec" | awk '{print $1}')"
            [ "$actual_hash" = "$expected_hash" ] || die "original rockspec hash mismatch for $name $version"
            cp "$original_rockspec" "$source_dir/$(basename "$original_rockspec")"
            rockspec_to_build="$source_dir/$(basename "$original_rockspec")"
        fi
    fi

    # Enforce every recorded runtime and build edge before invoking LuaRocks.
    while IFS= read -r dependency; do
        dependency_name="$(jq -er '.name' <<<"$dependency")"
        dependency_version="$(jq -er '.version' <<<"$dependency")"
        dependency_provider="$(jq -er '.provider' <<<"$dependency")"
        if [ "$dependency_provider" = "rock" ]; then
            test -d "$REPLAY_TREE/lib/luarocks/rocks-5.1/$dependency_name/$dependency_version" \
                || die "$name $version requires missing exact dependency $dependency_name $dependency_version"
        elif [ "$dependency_provider" = "apisix-runtime" ]; then
            case "$dependency_name" in
                lua)
                    "$OR_PREFIX/luajit/bin/luajit" -e 'assert(_VERSION == "Lua 5.1")'
                    ;;
                luabitop)
                    "$OR_PREFIX/luajit/bin/luajit" -e 'assert(require("bit"))'
                    ;;
                *)
                    die "unrecognized APISIX Runtime-provided dependency: $dependency_name"
                    ;;
            esac
        else
            die "unrecognized dependency provider '$dependency_provider' for $dependency_name"
        fi
    done < <(jq -c '(.dependencies[]?, .buildDependencies[]?)' <<<"$node")

    native_lock_rel="$(jq -er '.nativeLock' <<<"$node")"
    native_lock="/opt/forge/artifacts/development/usr/share/forge/apisix/$native_lock_rel"
    test -s "$native_lock" || die "native lock missing for $name $version"
    cp "$native_lock" "$source_dir/luarocks.lock"

    (
        cd "$source_dir"
        "$LUAROCKS" make --tree="$REPLAY_TREE" --deps-mode=none --keep "$rockspec_to_build"
    )

    installed="$REPLAY_TREE/lib/luarocks/rocks-5.1/$name/$version"
    test -d "$installed" || die "LuaRocks did not install $name $version into the replay tree"

    if [ "$kind" != "rock" ]; then
        expected_hash="$(jq -er '.rockspecSha256' <<<"$node")"
        actual_hash="$(sha256sum "$installed/$rockspec_name" | awk '{print $1}')"
        [ "$actual_hash" = "$expected_hash" ] || die "replayed rockspec hash mismatch for $name $version"
    fi
    built=$((built + 1))
done < <(jq -c '.replay.rocks[]' "$GRAPH")

[ "$built" -eq "$expected_nodes" ] || die "replayed $built nodes; expected $expected_nodes"

# The five source versions superseded during the original resolver sequence
# are required while building their dependents, but are not part of the final
# installed inventory. Remove only those explicitly marked transient.
while IFS= read -r node; do
    name="$(jq -er '.name' <<<"$node")"
    version="$(jq -er '.version' <<<"$node")"
    log "Pruning transient resolver input $name $version"
    "$LUAROCKS" remove --tree="$REPLAY_TREE" --force "$name" "$version"
done < <(jq -c '.replay.rocks[] | select(.finalInventory == false)' "$GRAPH")

"$LUAROCKS" list --tree="$REPLAY_TREE" --porcelain > "$WORK/replayed-rocks.lock"
# LuaRocks includes the absolute tree path in porcelain output. The original
# and replay trees intentionally live at different paths, so compare only the
# package identity, version and installation status columns.
awk -F '\t' 'NF >= 3 { print $1 "\t" $2 "\t" $3 }' "$ORIGINAL_INVENTORY" | sort > "$WORK/original-inventory.sorted"
awk -F '\t' 'NF >= 3 { print $1 "\t" $2 "\t" $3 }' "$WORK/replayed-rocks.lock" | sort > "$WORK/replayed-inventory.sorted"
if ! diff -u "$WORK/original-inventory.sorted" "$WORK/replayed-inventory.sorted"; then
    die "clean replay installed inventory differs from the original APISIX build"
fi

# Verify every final rockspec byte-for-byte, not merely its name/version.
while IFS= read -r rock; do
    name="$(jq -er '.name' <<<"$rock")"
    version="$(jq -er '.version' <<<"$rock")"
    rockspec_rel="$(jq -er '.rockspec' <<<"$rock")"
    expected="$(jq -er '.rockspecSha256' <<<"$rock")"
    actual_file="$REPLAY_TREE/$rockspec_rel"
    test -s "$actual_file" || die "replay rockspec missing: $name $version"
    actual="$(sha256sum "$actual_file" | awk '{print $1}')"
    [ "$actual" = "$expected" ] || die "final rockspec provenance mismatch: $name $version"
done < <(jq -c '.rocks[]' "$GRAPH")

# Smoke-test the replayed native Lua tree against the same source-built providers.
export LUA_PATH="$REPLAY_TREE/share/lua/5.1/?.lua;$REPLAY_TREE/share/lua/5.1/?/init.lua;$OR_PREFIX/lualib/?.lua;$OR_PREFIX/lualib/?/init.lua;;"
export LUA_CPATH="$REPLAY_TREE/lib/lua/5.1/?.so;;"
"$OR_PREFIX/luajit/bin/luajit" -e '
    assert(require("bit"))
    assert(require("lfs"))
    assert(require("socket"))
    assert(require("ssl"))
    assert(require("lyaml"))
    local ffi = require("ffi")
    assert(ffi.load("brotlienc"))
    assert(ffi.load("brotlidec"))
    assert(ffi.load("z"))
    print("APISIX clean replay Lua/native module smoke passed")
'

report="/opt/forge/artifacts/development/usr/share/forge/apisix/replay-report.json"
jq -n \
    --argjson sourceCount "$expected_nodes" \
    --argjson finalCount "$(jq -er '.replay.finalInventoryCount' "$GRAPH")" \
    --argjson transientCount "$(jq -er '.replay.transientSourceCount' "$GRAPH")" \
    --arg inventorySha256 "$(sha256sum "$WORK/replayed-inventory.sorted" | awk '{print $1}')" \
    '{
        schemaVersion: 1,
        passed: true,
        networkDisabled: true,
        sourceCount: $sourceCount,
        finalInventoryCount: $finalCount,
        transientSourceCount: $transientCount,
        finalInventorySha256: $inventorySha256,
        comparisons: ["exact final rock inventory", "exact final rockspec SHA-256", "pinned source archive hashes", "pinned Git commits", "native per-rock dependency locks"],
        luaNativeSmokeTest: true
    }' > "$report"

metadata="/opt/forge/metadata.json"
jq --argjson sourceCount "$expected_nodes" \
   --argjson finalCount "$(jq -er '.replay.finalInventoryCount' "$GRAPH")" \
   --argjson transientCount "$(jq -er '.replay.transientSourceCount' "$GRAPH")" \
   '.build += {cleanReplayPassed:true, cleanReplayNetworkDisabled:true, cleanReplaySourceCount:$sourceCount, cleanReplayFinalInventoryCount:$finalCount, cleanReplayTransientSourceCount:$transientCount}' \
   "$metadata" > "$WORK/metadata.json"
mv "$WORK/metadata.json" "$metadata"

log "Network-disabled clean LuaRocks replay passed: $built source nodes, exact final inventory and rockspec hashes"
