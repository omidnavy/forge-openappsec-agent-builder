#!/usr/bin/env bash
set -euo pipefail

: "${CROWDSEC_ENGINE_IMAGE:?set the pinned Forge CrowdSec runtime image}"
: "${SPOA_RUNTIME_IMAGE:?set the pinned Forge CrowdSec SPOA runtime image}"
: "${HAPROXY_RUNTIME_IMAGE:?set the pinned Forge HAProxy runtime image}"
: "${CURL_TEST_IMAGE:?set the digest-pinned curl test image}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

suffix="$$"
network="forge-crowdsec-haproxy-$suffix"
engine="forge-crowdsec-engine-$suffix"
bouncer="forge-crowdsec-spoa-$suffix"
haproxy="forge-haproxy-$suffix"
data_volume="forge-crowdsec-data-$suffix"
socket_dir="$RUNNER_TEMP/forge-crowdsec-spoa-socket-$suffix"
work_dir="$RUNNER_TEMP/forge-crowdsec-haproxy-$suffix"
blocked_ip="198.51.100.10"
allowed_ip="198.51.100.11"
bouncer_key="$(openssl rand -hex 32)"

mkdir -p "$work_dir/diagnostics"
finish() {
  local result="$1"
  trap - EXIT
  set +e
  for name in "$engine" "$bouncer" "$haproxy"; do
    docker logs --timestamps "$name" > "$work_dir/diagnostics/$name.log" 2>&1
    docker inspect "$name" > "$work_dir/diagnostics/$name.inspect.json" 2>/dev/null
  done
  docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json \
    > "$work_dir/diagnostics/crowdsec-bouncers.json" 2>&1
  docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json \
    > "$work_dir/diagnostics/crowdsec-decisions.json" 2>&1
  cp "$work_dir/"*-metadata.json "$work_dir/diagnostics/" 2>/dev/null
  if sudo test -S "$socket_dir/spoa.sock"; then
    sudo stat -c 'owner=%u:%g mode=%a type=%F' "$socket_dir/spoa.sock" \
      > "$work_dir/diagnostics/spoa-socket.txt"
  fi
  docker rm -f "$haproxy" "$bouncer" "$engine" >/dev/null 2>&1
  docker network rm "$network" >/dev/null 2>&1
  docker volume rm "$data_volume" >/dev/null 2>&1
  sudo rm -rf "$socket_dir" >/dev/null 2>&1
  echo "Diagnostics saved to $work_dir/diagnostics"
  exit "$result"
}
trap 'finish $?' EXIT

echo "Pulling pinned Forge-built runtime images."
docker pull "$CROWDSEC_ENGINE_IMAGE"
docker pull "$SPOA_RUNTIME_IMAGE"
docker pull "$HAPROXY_RUNTIME_IMAGE"
docker pull "$CURL_TEST_IMAGE"

extract_metadata() {
  local image="$1" destination="$2" label="$3" container
  echo "Extracting $label metadata from $image"
  container="$(docker create "$image")"
  docker cp "$container:/usr/share/forge/metadata.json" "$destination" || {
    echo "Missing /usr/share/forge/metadata.json in $label runtime image." >&2
    docker inspect "$image" >&2
    docker rm "$container" >/dev/null 2>&1 || true
    return 1
  }
  docker rm "$container" >/dev/null
  test -s "$destination"
  echo "Extracted $label metadata:"
  cat "$destination"
}
extract_metadata "$CROWDSEC_ENGINE_IMAGE" "$work_dir/crowdsec-metadata.json" "CrowdSec Engine"
extract_metadata "$SPOA_RUNTIME_IMAGE" "$work_dir/spoa-metadata.json" "CrowdSec SPOA"
extract_metadata "$HAPROXY_RUNTIME_IMAGE" "$work_dir/haproxy-metadata.json" "HAProxy"

echo "Validating CrowdSec Engine build metadata"
jq -e '.product == "crowdsec" and .version == "v1.8.3" and .target.platform == "linux/amd64" and .target.cpuTarget == "generic" and .build.staticLink == true' \
  "$work_dir/crowdsec-metadata.json" >/dev/null || { cat "$work_dir/crowdsec-metadata.json" >&2; exit 1; }
echo "Validating CrowdSec SPOA build metadata"
jq -e '.product == "crowdsec-spoa-bouncer" and .version == "v0.4.0" and .target.platform == "linux/amd64" and .target.cpuTarget == "generic" and .build.unitTests.result == "passed"' \
  "$work_dir/spoa-metadata.json" >/dev/null || { cat "$work_dir/spoa-metadata.json" >&2; exit 1; }
echo "Validating HAProxy build metadata"
jq -e '.product == "haproxy" and .version == "3.4.9" and .target.architecture == "amd64" and .target.cpuTarget == "generic" and (.build.testsRun == 1 or .build.testsRun == true)' \
  "$work_dir/haproxy-metadata.json" >/dev/null || { cat "$work_dir/haproxy-metadata.json" >&2; exit 1; }
echo "All three Forge product metadata contracts passed."

for image in "$CROWDSEC_ENGINE_IMAGE" "$SPOA_RUNTIME_IMAGE" "$HAPROXY_RUNTIME_IMAGE"; do
  os="$(docker image inspect "$image" --format '{{.Os}}')"
  arch="$(docker image inspect "$image" --format '{{.Architecture}}')"
  user="$(docker image inspect "$image" --format '{{.Config.User}}')"
  test "$os" = "linux"
  test "$arch" = "amd64"
  test "$user" = "65532:65532"
done

# Use the SPOA image's own packaged HAProxy integration snippet. The only
# locally authored file is a disposable test frontend that invokes its SPOE group.
spoa_config_container="$(docker create "$SPOA_RUNTIME_IMAGE")"
docker cp "$spoa_config_container:/usr/share/forge/examples/haproxy/crowdsec.cfg" "$work_dir/crowdsec.cfg"
docker rm "$spoa_config_container" >/dev/null

cat > "$work_dir/haproxy-spoe.cfg" <<'HAPROXY_TEST'
global
    log stdout format raw local0 info
    maxconn 128

defaults
    log global
    mode http
    option httplog
    timeout connect 5s
    timeout client 15s
    timeout server 15s

frontend forge_spoa_test
    bind :8080
    unique-id-format %[uuid()]
    unique-id-header X-Unique-ID
    filter spoe engine crowdsec config /etc/haproxy/crowdsec.cfg
    http-request send-spoe-group crowdsec crowdsec-http-no-body
    http-request deny deny_status 403 if { var(txn.crowdsec.remediation) -m str ban }
    default_backend app

backend crowdsec-spoa
    mode tcp
    timeout connect 2s
    timeout server 60s
    server spoa unix@/run/atlas/ipc/crowdsec-spoa/spoa.sock

backend app
    mode http
    http-request return status 200 content-type text/plain string forge-spoa-allowed
HAPROXY_TEST

echo "Starting the Forge-built CrowdSec Engine."
docker network create --driver bridge --subnet 198.51.100.0/24 "$network" >/dev/null
docker volume create "$data_volume" >/dev/null
docker run --detach \
  --name "$engine" \
  --network "$network" \
  --network-alias crowdsec \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=32m,uid=65532,gid=65532,mode=0750 \
  --mount "type=volume,src=$data_volume,dst=/var/lib/crowdsec/data" \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  "$CROWDSEC_ENGINE_IMAGE" >/dev/null

ready=0
for attempt in $(seq 1 90); do
  if docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$engine")" != "true" ]; then
    echo "Forge CrowdSec Engine exited before LAPI became ready." >&2
    docker logs "$engine" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  echo "Forge CrowdSec LAPI did not become ready." >&2
  docker logs "$engine" >&2 || true
  exit 1
fi

# Generate and register a throwaway bouncer key inside this disposable run.
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml machines list -o json >/dev/null
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers add forge-spoa-ci -k "$bouncer_key" >/dev/null
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip "$blocked_ip" --duration 5m --type ban --reason forge-crowdsec-haproxy-ci >/dev/null

sudo install -d -o 0 -g 997 -m 2770 "$socket_dir"

echo "Starting the Forge-built SPOA bouncer and HAProxy."
docker run --detach \
  --name "$bouncer" \
  --network "$network" \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa" \
  --group-add 997 \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --env CROWDSEC_URL=http://crowdsec:8080/ \
  --env CROWDSEC_KEY="$bouncer_key" \
  --env UPDATE_FREQUENCY=1s \
  --env LISTEN_TCP= \
  --env LISTEN_UNIX=/run/atlas/ipc/crowdsec-spoa/spoa.sock \
  --env PROMETHEUS_ENABLED=false \
  --env APPSEC_URL= \
  "$SPOA_RUNTIME_IMAGE" >/dev/null

socket_ready=0
for attempt in $(seq 1 40); do
  if sudo test -S "$socket_dir/spoa.sock"; then
    socket_ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$bouncer")" != "true" ]; then
    echo "Forge CrowdSec SPOA bouncer exited before creating its socket." >&2
    docker logs "$bouncer" >&2 || true
    exit 1
  fi
  sleep 0.25
done
test "$socket_ready" = "1" || {
  echo "Forge CrowdSec SPOA Unix socket was not created." >&2
  docker logs "$bouncer" >&2 || true
  exit 1
}
socket_metadata="$(sudo stat -c '%u:%g %a' "$socket_dir/spoa.sock")"
echo "SPOA socket owner/mode: $socket_metadata"
test "$socket_metadata" = "65532:997 660"

docker run --rm \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa,readonly" \
  --mount "type=bind,src=$work_dir/crowdsec.cfg,dst=/etc/haproxy/crowdsec.cfg,readonly" \
  --mount "type=bind,src=$work_dir/haproxy-spoe.cfg,dst=/etc/haproxy/test.cfg,readonly" \
  --group-add 997 --cap-drop=ALL --security-opt=no-new-privileges \
  "$HAPROXY_RUNTIME_IMAGE" -c -f /etc/haproxy/test.cfg

docker run --detach \
  --name "$haproxy" \
  --network "$network" \
  --network-alias haproxy \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  --mount "type=bind,src=$socket_dir,dst=/run/atlas/ipc/crowdsec-spoa,readonly" \
  --mount "type=bind,src=$work_dir/crowdsec.cfg,dst=/etc/haproxy/crowdsec.cfg,readonly" \
  --mount "type=bind,src=$work_dir/haproxy-spoe.cfg,dst=/etc/haproxy/test.cfg,readonly" \
  --group-add 997 --cap-drop=ALL --security-opt=no-new-privileges \
  "$HAPROXY_RUNTIME_IMAGE" -db -f /etc/haproxy/test.cfg >/dev/null

allowed_status=""
for attempt in $(seq 1 40); do
  allowed_status="$(docker run --rm --network "$network" --ip "$allowed_ip" "$CURL_TEST_IMAGE" \
    --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' \
    http://haproxy:8080/ 2>/dev/null || true)"
  if [ "$allowed_status" = "200" ]; then break; fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$haproxy")" != "true" ]; then
    docker logs "$haproxy" >&2 || true
    exit 1
  fi
  sleep 0.25
done
test "$allowed_status" = "200"

blocked_status=""
for attempt in $(seq 1 60); do
  blocked_status="$(docker run --rm --network "$network" --ip "$blocked_ip" "$CURL_TEST_IMAGE" \
    --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' \
    http://haproxy:8080/ 2>/dev/null || true)"
  if [ "$blocked_status" = "403" ]; then break; fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$bouncer")" != "true" ]; then
    docker logs "$bouncer" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$blocked_status" != "403" ]; then
  echo "Forge CrowdSec decision was not enforced; last HTTP status=$blocked_status." >&2
  exit 1
fi

allowed_status="$(docker run --rm --network "$network" --ip "$allowed_ip" "$CURL_TEST_IMAGE" \
  --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' \
  http://haproxy:8080/)"
test "$allowed_status" = "200"

for container in "$engine" "$bouncer" "$haproxy"; do
  container_user="$(docker inspect --format='{{.Config.User}}' "$container")"
  readonly_root="$(docker inspect --format='{{.HostConfig.ReadonlyRootfs}}' "$container")"
  test "$container_user" = "65532:65532"
  test "$readonly_root" = "true"
done

docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json \
  | grep -q 'forge-spoa-ci'
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json \
  | grep -q "$blocked_ip"

echo "PASS: Forge CrowdSec v1.8.3 -> Forge SPOA Bouncer v0.4.0 -> Forge HAProxy 3.4.9."
echo "PASS: banned source received HTTP 403; clean source received HTTP 200."
echo "PASS: SPOA UDS owner/mode is 65532:997/0660; all three containers are non-root/read-only."
