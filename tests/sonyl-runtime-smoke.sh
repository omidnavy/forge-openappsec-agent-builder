#!/usr/bin/env bash
set -Eeuo pipefail

image="${1:?usage: sonyl-runtime-smoke.sh IMAGE REPOSITORY_ROOT}"
repo_root="${2:?usage: sonyl-runtime-smoke.sh IMAGE REPOSITORY_ROOT}"
origin_log="${RUNNER_TEMP:-/tmp}/sonyl-origin.log"
runtime_log="${RUNNER_TEMP:-/tmp}/sonyl-runtime.log"
origin_pid=""

cleanup() {
  docker logs sonyl-runtime-test > "$runtime_log" 2>&1 || true
  docker rm -f sonyl-runtime-test >/dev/null 2>&1 || true
  if [[ -n "$origin_pid" ]]; then
    kill "$origin_pid" >/dev/null 2>&1 || true
    wait "$origin_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

python3 "$repo_root/products/vinyl-cache/tests/counter-origin.py" \
  --host 127.0.0.1 --port 18081 > "$origin_log" 2>&1 &
origin_pid=$!

docker run -d \
  --name sonyl-runtime-test \
  --network host \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /var/lib/vinyl-cache:rw,nosuid,nodev,exec,size=512m,uid=65532,gid=65532,mode=0700 \
  --tmpfs /run/vinyl-cache:rw,nosuid,nodev,noexec,size=16m,uid=65532,gid=65532,mode=0700 \
  --ulimit memlock=-1:-1 \
  "$image" >/dev/null

ready=0
for attempt in $(seq 1 60); do
  if curl --fail --silent --show-error --max-time 2 \
      http://127.0.0.1:8080/sonyl-runtime-smoke > "$RUNNER_TEMP/sonyl-first.txt" 2>/dev/null; then
    ready=1
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' sonyl-runtime-test)" != "true" ]]; then
    docker logs sonyl-runtime-test >&2 || true
    exit 1
  fi
  sleep 1
done

if [[ "$ready" != "1" ]]; then
  echo "Sonyl runtime did not become ready." >&2
  docker logs sonyl-runtime-test >&2 || true
  exit 1
fi

curl --fail --silent --show-error http://127.0.0.1:8080/sonyl-runtime-smoke > "$RUNNER_TEMP/sonyl-second.txt"
test "$(cat "$RUNNER_TEMP/sonyl-first.txt")" = "$(cat "$RUNNER_TEMP/sonyl-second.txt")"

curl --fail --silent --show-error \
  -H 'Authorization: Bearer sonyl-runtime-test' \
  http://127.0.0.1:8080/sonyl-runtime-smoke > "$RUNNER_TEMP/sonyl-authenticated.txt"
test "$(cat "$RUNNER_TEMP/sonyl-authenticated.txt")" != "$(cat "$RUNNER_TEMP/sonyl-first.txt")"

curl --fail --silent --show-error http://127.0.0.1:8080/sonyl-runtime-smoke > "$RUNNER_TEMP/sonyl-third.txt"
test "$(cat "$RUNNER_TEMP/sonyl-third.txt")" = "$(cat "$RUNNER_TEMP/sonyl-first.txt")"

runtime_user="$(docker inspect --format '{{.Config.User}}' sonyl-runtime-test)"
readonly_root="$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' sonyl-runtime-test)"
test "$runtime_user" = "65532:65532"
test "$readonly_root" = "true"

{
  echo "Sonyl runtime cache smoke passed."
  echo "Anonymous repeated GET: cache hit."
  echo "Authorization-bearing GET: bypassed shared cache."
  echo "Anonymous cached object remained intact after bypass."
  echo "Runtime user: $runtime_user."
  echo "Read-only root filesystem: $readonly_root."
  echo "Capabilities dropped; workdir tmpfs is executable and owned by UID/GID 65532."
} | tee "${RUNNER_TEMP:-/tmp}/sonyl-runtime-summary.log"
