#!/usr/bin/env bash
set -euo pipefail

: "${SPOA_RUNTIME_IMAGE:?SPOA_RUNTIME_IMAGE must name the built bouncer runtime image}"
: "${HAPROXY_RUNTIME_IMAGE:?HAPROXY_RUNTIME_IMAGE must name the tested HAProxy runtime image}"
: "${CROWDSEC_ENGINE_IMAGE:?CROWDSEC_ENGINE_IMAGE must name the pinned CrowdSec test engine image}"
: "${CURL_TEST_IMAGE:?CURL_TEST_IMAGE must name the pinned curl test image}"

network="forge-crowdsec-spoa-$$"
engine="forge-crowdsec-spoa-engine-$$"
bouncer="forge-crowdsec-spoa-bouncer-$$"
haproxy="forge-crowdsec-spoa-haproxy-$$"
engine_volume="forge-crowdsec-spoa-data-$$"
socket_dir="$RUNNER_TEMP/forge-crowdsec-spoa-socket-$$"
blocked_ip="198.51.100.10"
allowed_ip="198.51.100.11"
bouncer_key="$(openssl rand -hex 32)"

cleanup() {
  docker rm -f "$haproxy" "$bouncer" "$engine" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "$engine_volume" >/dev/null 2>&1 || true
  sudo rm -rf "$socket_dir" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker pull "$CROWDSEC_ENGINE_IMAGE"
docker pull "$CURL_TEST_IMAGE"
docker network create --driver bridge --subnet 198.51.100.0/24 "$network" >/dev/null
docker volume create "$engine_volume" >/dev/null

docker run --detach --name "$engine" --network "$network" --network-alias crowdsec --mount "type=volume,src=$engine_volume,dst=/var/lib/crowdsec/data" --env DISABLE_ONLINE_API=true --env DISABLE_AGENT=true --env CROWDSEC_BYPASS_DB_VOLUME_CHECK=true --env CI_TESTING=true --env LOCAL_API_URL=http://127.0.0.1:8080 "$CROWDSEC_ENGINE_IMAGE" >/dev/null

engine_ready=0
for attempt in $(seq 1 60); do
  if docker exec "$engine" cscli bouncers list -o json >/dev/null 2>&1; then
    engine_ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$engine")" != "true" ]; then
    docker logs "$engine" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$engine_ready" != "1" ]; then
  echo "CrowdSec LAPI did not become ready." >&2
  docker logs "$engine" >&2 || true
  exit 1
fi

# The API key is generated and registered only inside this ephemeral CI run.
docker exec "$engine" cscli machines list -o json >/dev/null
docker exec "$engine" cscli bouncers add forge-spoa-ci -k "$bouncer_key" >/dev/null
docker exec "$engine" cscli decisions add --ip "$blocked_ip" --duration 5m --type ban --reason forge-crowdsec-spoa-ci >/dev/null

sudo install -d -o 0 -g 997 -m 2770 "$socket_dir"

docker run --detach --name "$bouncer" --network "$network" --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa" --group-add 997 --cap-drop=ALL --security-opt=no-new-privileges --env CROWDSEC_URL=http://crowdsec:8080/ --env CROWDSEC_KEY="$bouncer_key" --env UPDATE_FREQUENCY=1s --env LISTEN_TCP= --env LISTEN_UNIX=/run/atlas/ipc/crowdsec-spoa/spoa.sock --env PROMETHEUS_ENABLED=false --env APPSEC_URL= "$SPOA_RUNTIME_IMAGE" >/dev/null

socket_ready=0
for attempt in $(seq 1 40); do
  if sudo test -S "$socket_dir/spoa.sock"; then
    socket_ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$bouncer")" != "true" ]; then
    docker logs "$bouncer" >&2 || true
    exit 1
  fi
  sleep 0.25
done
if [ "$socket_ready" != "1" ]; then
  echo "CrowdSec SPOA Unix socket was not created." >&2
  docker logs "$bouncer" >&2 || true
  exit 1
fi
socket_metadata="$(sudo stat -c '%u:%g %a' "$socket_dir/spoa.sock")"
echo "CrowdSec SPOA socket metadata: $socket_metadata"
test "$socket_metadata" = "65532:997 660"

docker run --rm --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa,readonly" --mount "type=bind,src=$GITHUB_WORKSPACE/products/crowdsec-spoa-bouncer/runtime/haproxy/crowdsec.cfg,dst=/etc/haproxy/crowdsec.cfg,readonly" --mount "type=bind,src=$GITHUB_WORKSPACE/products/crowdsec-spoa-bouncer/tests/haproxy-spoe.cfg,dst=/etc/haproxy/test.cfg,readonly" --group-add 997 --cap-drop=ALL --security-opt=no-new-privileges "$HAPROXY_RUNTIME_IMAGE" -c -f /etc/haproxy/test.cfg

docker run --detach --name "$haproxy" --network "$network" --network-alias haproxy --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa,readonly" --mount "type=bind,src=$GITHUB_WORKSPACE/products/crowdsec-spoa-bouncer/runtime/haproxy/crowdsec.cfg,dst=/etc/haproxy/crowdsec.cfg,readonly" --mount "type=bind,src=$GITHUB_WORKSPACE/products/crowdsec-spoa-bouncer/tests/haproxy-spoe.cfg,dst=/etc/haproxy/test.cfg,readonly" --group-add 997 --cap-drop=ALL --security-opt=no-new-privileges "$HAPROXY_RUNTIME_IMAGE" -db -f /etc/haproxy/test.cfg >/dev/null

# Wait for the clean source to reach HAProxy and pass through the SPOE path.
allowed_status=""
for attempt in $(seq 1 40); do
  allowed_status="$(docker run --rm --network "$network" --ip "$allowed_ip" "$CURL_TEST_IMAGE" --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' http://haproxy:8080/ 2>/dev/null || true)"
  if [ "$allowed_status" = "200" ]; then
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$haproxy")" != "true" ]; then
    docker logs "$haproxy" >&2 || true
    exit 1
  fi
  sleep 0.25
done
test "$allowed_status" = "200"

# The active LAPI decision must reach the SPOA bouncer and be enforced by HAProxy.
blocked_status=""
for attempt in $(seq 1 60); do
  blocked_status="$(docker run --rm --network "$network" --ip "$blocked_ip" "$CURL_TEST_IMAGE" --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' http://haproxy:8080/ 2>/dev/null || true)"
  if [ "$blocked_status" = "403" ]; then
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$bouncer")" != "true" ]; then
    docker logs "$bouncer" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$blocked_status" != "403" ]; then
  echo "CrowdSec decision was not enforced by HAProxy; last HTTP status=$blocked_status" >&2
  echo "CrowdSec engine logs:" >&2
  docker logs "$engine" >&2 || true
  echo "SPOA bouncer logs:" >&2
  docker logs "$bouncer" >&2 || true
  echo "HAProxy logs:" >&2
  docker logs "$haproxy" >&2 || true
  exit 1
fi

allowed_status="$(docker run --rm --network "$network" --ip "$allowed_ip" "$CURL_TEST_IMAGE" --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' http://haproxy:8080/)"
test "$allowed_status" = "200"

bouncer_user="$(docker inspect --format='{{.Config.User}}' "$bouncer")"
bouncer_readonly="$(docker inspect --format='{{.HostConfig.ReadonlyRootfs}}' "$bouncer")"
haproxy_user="$(docker inspect --format='{{.Config.User}}' "$haproxy")"
haproxy_readonly="$(docker inspect --format='{{.HostConfig.ReadonlyRootfs}}' "$haproxy")"
test "$bouncer_user" = "65532:65532"
test "$bouncer_readonly" = "true"
test "$haproxy_user" = "65532:65532"
test "$haproxy_readonly" = "true"

docker stop --time 15 "$haproxy" "$bouncer" "$engine" >/dev/null
echo "CrowdSec v1.8.3 decision stream -> SPOA v0.4.0 Unix socket -> HAProxy 3.4.9 passed: blocked source=403, clean source=200, socket=65532:997/0660, both proxies non-root/read-only."
