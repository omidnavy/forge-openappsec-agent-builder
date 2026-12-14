#!/bin/sh
set -eu

test_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
work="$(mktemp -d /tmp/sonyl-cache-smoke.XXXXXX)"
origin_pid=
cache_pid=

cleanup() {
    if [ -n "$cache_pid" ]; then
        kill -TERM "$cache_pid" >/dev/null 2>&1 || true
        wait "$cache_pid" 2>/dev/null || true
    fi
    if [ -n "$origin_pid" ]; then
        kill -TERM "$origin_pid" >/dev/null 2>&1 || true
        wait "$origin_pid" 2>/dev/null || true
    fi
    rm -rf "$work"
}
trap cleanup EXIT INT TERM

mkdir -p "$work/vinyl-work"
python3 "$test_dir/counter-origin.py" --host 127.0.0.1 --port 18081 >"$work/origin.log" 2>&1 &
origin_pid=$!

vinyld -F -j none \
    -a 127.0.0.1:18080 \
    -f "$test_dir/default.vcl" \
    -s malloc,64M \
    -n "$work/vinyl-work" >"$work/vinyld.log" 2>&1 &
cache_pid=$!

ready=0
attempt=0
while [ "$attempt" -lt 40 ]; do
    if curl --fail --silent --show-error --max-time 1 \
        http://127.0.0.1:18080/sonyl-cache-smoke >"$work/first" 2>/dev/null; then
        ready=1
        break
    fi
    if ! kill -0 "$cache_pid" 2>/dev/null; then
        cat "$work/vinyld.log" >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.25
done

if [ "$ready" != "1" ]; then
    echo "Sonyl did not become ready for the cache smoke test." >&2
    cat "$work/vinyld.log" >&2
    exit 1
fi

curl --fail --silent --show-error http://127.0.0.1:18080/sonyl-cache-smoke >"$work/second"
test "$(cat "$work/first")" = "$(cat "$work/second")"

# Authenticated retrieval must bypass the shared cache.
curl --fail --silent --show-error \
    -H 'Authorization: Bearer sonyl-smoke-test' \
    http://127.0.0.1:18080/sonyl-cache-smoke >"$work/authenticated"
test "$(cat "$work/authenticated")" != "$(cat "$work/first")"

# The bypass must not replace the anonymous cached object.
curl --fail --silent --show-error http://127.0.0.1:18080/sonyl-cache-smoke >"$work/third"
test "$(cat "$work/third")" = "$(cat "$work/first")"

echo "Sonyl runtime cache smoke passed: cache hit, authenticated bypass, cache retained."
