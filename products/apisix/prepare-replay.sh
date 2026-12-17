#!/usr/bin/env bash
set -Eeuo pipefail

GRAPH=${1:?usage: prepare-replay.sh GRAPH APISIX_SOURCE OUTPUT_DIR}
APISIX_SOURCE=${2:?missing APISIX source checkout}
OUTPUT=${3:?missing replay input output directory}

log() { printf '[forge-apisix-replay-prepare] %s\n' "$*"; }
die() { printf '[forge-apisix-replay-prepare] ERROR: %s\n' "$*" >&2; exit 1; }

test -s "$GRAPH"
test -d "$APISIX_SOURCE/.git"
rm -rf "$OUTPUT"
mkdir -p "$OUTPUT/nodes"
: > "$OUTPUT/index.tsv"

normalize_git_url() {
    local value="$1"
    value="${value#git+}"
    value="${value#git://}"
    value="${value#https://}"
    value="${value#http://}"
    value="${value%.git}"
    printf '%s' "$value"
}

count=0
while IFS= read -r node; do
    order="$(jq -er '.order' <<<"$node")"
    name="$(jq -er '.name' <<<"$node")"
    version="$(jq -er '.version' <<<"$node")"
    kind="$(jq -er '.source.kind' <<<"$node")"
    url="$(jq -er '.source.url' <<<"$node")"
    node_dir="$OUTPUT/nodes/$order"
    mkdir -p "$node_dir"

    case "$kind" in
        rock)
            expected="$(jq -er '.source.rockArchiveSha256' <<<"$node")"
            file="$node_dir/$name-$version.src.rock"
            log "Fetching source rock $name $version"
            curl --fail --location --retry 3 --silent --show-error "$url" -o "$file"
            printf '%s  %s\n' "$expected" "$file" | sha256sum --check --status \
                || die "source-rock SHA-256 mismatch: $name $version"
            printf '%s\t%s\t%s\t%s\n' "$order" "$name" "$version" "$file" >> "$OUTPUT/index.tsv"
            ;;
        archive)
            expected="$(jq -er '.source.archiveSha256' <<<"$node")"
            file="$node_dir/source.archive"
            log "Fetching source archive $name $version"
            curl --fail --location --retry 3 --silent --show-error "$url" -o "$file"
            printf '%s  %s\n' "$expected" "$file" | sha256sum --check --status \
                || die "source archive SHA-256 mismatch: $name $version"
            printf '%s\t%s\t%s\t%s\n' "$order" "$name" "$version" "$file" >> "$OUTPUT/index.tsv"
            ;;
        git)
            expected="$(jq -er '.source.immutableCommit' <<<"$node")"
            tag="$(jq -r '.source.tag // empty' <<<"$node")"
            branch="$(jq -r '.source.branch // empty' <<<"$node")"
            repo="$node_dir/repository"
            if [ "$name" = "apisix" ]; then
                actual_origin="$(git -C "$APISIX_SOURCE" remote get-url origin)"
                [ "$(normalize_git_url "$actual_origin")" = "$(normalize_git_url "$url")" ] \
                    || die "APISIX source remote does not match the graph source URL"
                actual_head="$(git -C "$APISIX_SOURCE" rev-parse HEAD)"
                [ "$actual_head" = "$expected" ] || die "APISIX checkout commit mismatch: $actual_head != $expected"
                [ -z "$(git -C "$APISIX_SOURCE" status --porcelain --untracked-files=no)" ] \
                    || die "APISIX source checkout has tracked modifications; refusing to stage a non-source tree"
                # The build checkout is a blob-filtered partial clone. Cloning it locally
                # can make GitHub attempt a lazy fetch of missing promisor objects. Stage
                # the already-materialized, clean tracked worktree instead; its commit is
                # verified above and the tar contains only files tracked by that commit.
                file="$node_dir/source-tree.tar"
                git -C "$APISIX_SOURCE" ls-files -z | tar -C "$APISIX_SOURCE" -cf "$file" --null -T -
                printf '%s\t%s\t%s\t%s\n' "$order" "$name" "$version" "$file" >> "$OUTPUT/index.tsv"
                count=$((count + 1))
                continue
            else
                clone_url="$url"
                case "$clone_url" in
                    git://*) clone_url="https://${clone_url#git://}" ;;
                    git+https://*) clone_url="${clone_url#git+}" ;;
                esac
                git clone --quiet --no-checkout "$clone_url" "$repo"
                actual_origin="$(git -C "$repo" remote get-url origin)"
                [ "$(normalize_git_url "$actual_origin")" = "$(normalize_git_url "$url")" ] \
                    || die "Git origin mismatch for $name $version"
                if ! git -C "$repo" fetch --quiet --depth=1 origin "$expected"; then
                    found=0
                    for ref in "$tag" "$branch"; do
                        [ -n "$ref" ] || continue
                        for namespace in tags heads; do
                            if git -C "$repo" fetch --quiet --depth=1 origin "refs/$namespace/$ref"; then
                                if git -C "$repo" cat-file -e "$expected^{commit}" 2>/dev/null; then
                                    found=1
                                    break 2
                                fi
                            fi
                        done
                    done
                    [ "$found" -eq 1 ] || die "cannot retrieve pinned Git commit $expected for $name $version"
                fi
            fi
            git -C "$repo" checkout --quiet --detach "$expected"
            actual="$(git -C "$repo" rev-parse HEAD)"
            [ "$actual" = "$expected" ] || die "Git commit mismatch for $name $version: $actual != $expected"

            ref="${tag:-$branch}"
            if [ -n "$ref" ] && [ "$ref" != "master" ]; then
                git -C "$repo" branch -f "$ref" "$expected" >/dev/null 2>&1 || true
                git -C "$repo" tag -f "$ref" "$expected" >/dev/null 2>&1 || true
            fi
            default_branch="${branch:-${tag:-forge-replay}}"
            git -C "$repo" branch -f "$default_branch" "$expected" >/dev/null 2>&1 || true
            git -C "$repo" symbolic-ref HEAD "refs/heads/$default_branch"
            printf '%s\t%s\t%s\t%s\n' "$order" "$name" "$version" "$repo" >> "$OUTPUT/index.tsv"
            ;;
        *)
            die "unsupported source kind '$kind' for $name $version"
            ;;
    esac
    count=$((count + 1))
done < <(jq -c '.replay.rocks[]' "$GRAPH")

expected_count="$(jq -er '.replay.sourceCount' "$GRAPH")"
[ "$count" -eq "$expected_count" ] || die "staged $count sources; graph requires $expected_count"
[ "$(wc -l < "$OUTPUT/index.tsv")" -eq "$expected_count" ] || die "replay source index is incomplete"

cp "$GRAPH" "$OUTPUT/resolved-rocks.graph.json"
log "Staged and hash-verified all $count immutable source inputs"
