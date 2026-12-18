#!/usr/bin/env bash
set -euo pipefail

if [ -z "$CROWDSEC_RUNTIME_IMAGE" ]; then
  echo "CROWDSEC_RUNTIME_IMAGE must name the built CrowdSec runtime image." >&2
  exit 64
fi

suffix="$$"
container="forge-crowdsec-engine-$suffix"
volume="forge-crowdsec-data-$suffix"
bouncer_key="$(openssl rand -hex 32)"

cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "$volume" >/dev/null

docker run --detach \
  --name "$container" \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=32m,uid=65532,gid=65532,mode=0750 \
  --mount "type=volume,src=$volume,dst=/var/lib/crowdsec/data" \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  "$CROWDSEC_RUNTIME_IMAGE" >/dev/null

ready=0
for attempt in $(seq 1 90); do
  if docker exec "$container" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$container")" != "true" ]; then
    docker logs "$container" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  echo "CrowdSec LAPI did not become ready." >&2
  docker logs "$container" >&2 || true
  exit 1
fi

docker exec "$container" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers add forge-engine-smoke -k "$bouncer_key" >/dev/null
docker exec "$container" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip 198.51.100.10 --duration 5m --type ban --reason forge-crowdsec-engine-smoke >/dev/null

docker exec "$container" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json \
  | grep -q 'forge-engine-smoke'
docker exec "$container" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json \
  | grep -q '198.51.100.10'

container_user="$(docker inspect --format='{{.Config.User}}' "$container")"
readonly_root="$(docker inspect --format='{{.HostConfig.ReadonlyRootfs}}' "$container")"
test "$container_user" = "65532:65532"
test "$readonly_root" = "true"

docker exec "$container" /usr/local/bin/crowdsec -version
echo "CrowdSec rootless/read-only runtime and local LAPI smoke test passed."
