#!/bin/sh
set -eu

test_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
work="$(mktemp -d /tmp/sonyl-cache-smoke.XXXXXX)"
origin_pid=
cache_pid=

cleanup() {
    status=$?
    trap - EXIT INT TERM
    if [ "$status" -ne 0 ]; then
        echo "Sonyl build-stage cache smoke failed (exit $status)." >&2
        for response in first second authenticated third; do
            if [ -f "$work/$response" ]; then
                printf '%s response: ' "$response" >&2
                cat "$work/$response" >&2
                echo >&2
            fi
        done
        for log in origin.log vinyld.log; do
            if [ -f "$work/$log" ]; then
                echo "--- $log ---" >&2
                cat "$work/$log" >&2
            fi
        done
    fi
    if [ -n "$cache_pid" ]; then
        kill -TERM "$cache_pid" >/dev/null 2>&1 || true
        wait "$cache_pid" 2>/dev/null || true
    fi
    if [ -n "$origin_pid" ]; then
        kill -TERM "$origin_pid" >/dev/null 2>&1 || true
        wait "$origin_pid" 2>/dev/null || true
    fi
    rm -rf "$work"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

assert_same() {
    label=$1
    expected=$2
    actual=$3
    if ! cmp -s "$expected" "$actual"; then
        echo "FAIL: $label: expected response did not match." >&2
        return 1
    fi
    echo "PASS: $label"
}

assert_different() {
    label=$1
    first=$2
    second=$3
    if cmp -s "$first" "$second"; then
        echo "FAIL: $label: responses unexpectedly matched." >&2
        return 1
    fi
    echo "PASS: $label"
}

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
        echo "Sonyl daemon exited before becoming ready." >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.25
done

if [ "$ready" != "1" ]; then
    echo "Sonyl did not become ready for the cache smoke test." >&2
    exit 1
fi

curl --fail --silent --show-error --max-time 5 \
    http://127.0.0.1:18080/sonyl-cache-smoke >"$work/second"
assert_same "anonymous repeated GET is a cache hit" "$work/first" "$work/second"

# Authenticated retrieval must bypass the shared cache.
curl --fail --silent --show-error --max-time 5 \
    -H 'Authorization: Bearer sonyl-smoke-test' \
    http://127.0.0.1:18080/sonyl-cache-smoke >"$work/authenticated"
assert_different "Authorization-bearing GET bypasses cache" "$work/first" "$work/authenticated"

# The bypass must not replace the anonymous cached object.
curl --fail --silent --show-error --max-time 5 \
    http://127.0.0.1:18080/sonyl-cache-smoke >"$work/third"
assert_same "anonymous cached object survives bypass" "$work/first" "$work/third"

echo "Sonyl runtime cache smoke passed: cache hit, authenticated bypass, cache retained."
