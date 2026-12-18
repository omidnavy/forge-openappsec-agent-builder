#!/usr/bin/env bash
set -Eeuo pipefail

: "${CROWDSEC_RUNTIME_IMAGE:?set the Forge CrowdSec Engine runtime image}"
: "${OPENRESTY_RUNTIME_IMAGE:?set the combined APISIX Runtime + bouncer image}"

suffix="${GITHUB_RUN_ID:-local}-$$"
network="forge-crowdsec-openresty-$suffix"
engine="forge-crowdsec-engine-$suffix"
bouncer="forge-crowdsec-openresty-$suffix"
volume="forge-crowdsec-data-$suffix"
config_dir="${RUNNER_TEMP:-/tmp}/forge-crowdsec-openresty-live-$suffix"
bouncer_key="$(openssl rand -hex 32)"
mkdir -p "$config_dir"

cleanup() {
  docker rm -f "$bouncer" "$engine" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -rf "$config_dir"
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker volume create "$volume" >/dev/null

docker run --detach \
  --name "$engine" \
  --network "$network" \
  --network-alias crowdsec-engine \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=32m,uid=65532,gid=65532,mode=0750 \
  --mount "type=volume,src=$volume,dst=/var/lib/crowdsec/data" \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  "$CROWDSEC_RUNTIME_IMAGE" >/dev/null

ready=0
for attempt in $(seq 1 90); do
  if docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$engine")" != "true" ]; then
    docker logs "$engine" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  echo "Forge CrowdSec Engine LAPI did not become ready." >&2
  docker logs "$engine" >&2 || true
  exit 1
fi

docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers add forge-openresty-integration -k "$bouncer_key" >/dev/null
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip 198.51.100.10 --duration 5m --type ban --reason forge-openresty-live-engine >/dev/null

cat > "$config_dir/crowdsec-openresty-bouncer.conf" <<EOF
ENABLED=true
API_URL=http://crowdsec-engine:8080
API_KEY=$bouncer_key
CACHE_EXPIRATION=1
BOUNCING_ON_TYPE=ban
FALLBACK_REMEDIATION=ban
REQUEST_TIMEOUT=3000
UPDATE_FREQUENCY=10
MODE=live
BAN_TEMPLATE_PATH=/var/lib/crowdsec/lua/templates/ban.html
SSL_VERIFY=true
EOF

cat > "$config_dir/nginx.conf" <<'EOF'
worker_processes 1;
error_log stderr info;
pid /tmp/nginx.pid;

events {
    worker_connections 128;
}

http {
    # OpenResty cosockets use NGINX's resolver, not the container's libc resolver.
    # Docker's embedded DNS resolves the crowdsec-engine network alias.
    resolver 127.0.0.11 ipv6=off valid=5s;

    include /usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf;

    server {
        listen 0.0.0.0:18080;
        # Isolated CI test network only: trust the request's synthetic client IP.
        set_real_ip_from 0.0.0.0/0;
        real_ip_header X-Forwarded-For;

        location / {
            content_by_lua_block {
                ngx.say("allowed")
            }
        }
    }
}
EOF

docker run --detach \
  --name "$bouncer" \
  --network "$network" \
  --read-only \
  --user 65532:65532 \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/logs:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/client_body_temp:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/proxy_temp:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/fastcgi_temp:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/uwsgi_temp:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /usr/local/openresty/nginx/scgi_temp:rw,nosuid,nodev,size=8m,uid=65532,gid=65532,mode=0750 \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --mount "type=bind,src=$config_dir/nginx.conf,dst=/tmp/nginx.conf,readonly" \
  --mount "type=bind,src=$config_dir/crowdsec-openresty-bouncer.conf,dst=/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf,readonly" \
  --publish 127.0.0.1:18083:18080 \
  "$OPENRESTY_RUNTIME_IMAGE" \
  -p /usr/local/openresty/nginx/ -c /tmp/nginx.conf -g 'daemon off;'

ready=0
for attempt in $(seq 1 40); do
  status="$(curl --silent --show-error --max-time 1 -o "$config_dir/ready.txt" -w '%{http_code}' \
    -H 'X-Forwarded-For: 198.51.100.11' http://127.0.0.1:18083/ 2>/dev/null || true)"
  if [ "$status" = "200" ]; then
    ready=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$bouncer")" != "true" ]; then
    docker logs "$bouncer" >&2 || true
    exit 1
  fi
  sleep 0.25
done
test "$ready" = "1" || {
  echo "OpenResty did not become ready against the live Forge LAPI." >&2
  docker logs "$bouncer" >&2 || true
  exit 1
}

clean_status="$(curl --silent --show-error --max-time 5 -o "$config_dir/clean.txt" -w '%{http_code}' \
  -H 'X-Forwarded-For: 198.51.100.11' http://127.0.0.1:18083/)"
printf 'Live integration clean-client status: %s\n' "$clean_status"
test "$clean_status" = "200"
grep -Fx "allowed" "$config_dir/clean.txt"

banned_status="$(curl --silent --show-error --max-time 5 -o "$config_dir/banned.txt" -w '%{http_code}' \
  -H 'X-Forwarded-For: 198.51.100.10' http://127.0.0.1:18083/)"
printf 'Live integration banned-client status: %s\n' "$banned_status"
if [ "$banned_status" != "403" ]; then
  echo "Expected the Engine-banned client to receive HTTP 403; response body follows:" >&2
  cat "$config_dir/banned.txt" >&2 || true
  echo "OpenResty container logs (last 200 lines):" >&2
  docker logs --tail 200 "$bouncer" >&2 || true
  echo "Engine bouncer registrations:" >&2
  docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json >&2 || true
  echo "Engine decisions:" >&2
  docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json >&2 || true
  exit 1
fi

if ! bouncer_list="$(docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json)"; then
  echo "Unable to query registered Engine bouncers." >&2
  exit 1
fi
printf 'Engine bouncer registration: %s\n' "$bouncer_list"
grep -q 'forge-openresty-integration' <<< "$bouncer_list"

if ! engine_decisions="$(docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json)"; then
  echo "Unable to query Engine decisions." >&2
  exit 1
fi
printf 'Engine decisions: %s\n' "$engine_decisions"
grep -q '198.51.100.10' <<< "$engine_decisions"

echo "CrowdSec OpenResty live Engine integration passed: clean=200 banned=403; Engine=v1.8.3; Bouncer=1.2.5."
