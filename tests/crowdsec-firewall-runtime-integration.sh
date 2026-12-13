#!/usr/bin/env bash
set -Eeuo pipefail

: "${OUTPUT:?Set OUTPUT to the exported CrowdSec Firewall Bouncer artifact directory}"
: "${CROWDSEC_ENGINE_IMAGE:?Set the digest-pinned Forge CrowdSec Engine image}"
: "${CURL_TEST_IMAGE:?Set the digest-pinned curl test image}"
: "${FIREWALL_TEST_IMAGE:?Set the digest-pinned Debian test image}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

suffix="$$"
network="forge-crowdsec-fw-it-${suffix}"
engine="forge-crowdsec-fw-engine-${suffix}"
firewall="forge-crowdsec-fw-target-${suffix}"
volume="forge-crowdsec-fw-data-${suffix}"
work="${RUNNER_TEMP}/forge-crowdsec-fw-it-${suffix}"
blocked_v4="172.31.240.20"
allowed_v4="172.31.240.21"
blocked_v6="fd42:4242:4242::20"
allowed_v6="fd42:4242:4242::21"
firewall_v4="172.31.240.10"
firewall_v6="fd42:4242:4242::10"
bouncer_key="$(openssl rand -hex 32)"

mkdir -p "${work}/diagnostics"
finish() {
  local result="$1"
  trap - EXIT
  set +e
  docker logs --timestamps "${engine}" > "${work}/diagnostics/crowdsec-engine.log" 2>&1
  docker exec "${engine}" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json \
    > "${work}/diagnostics/bouncers.json" 2>&1
  docker exec "${engine}" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json \
    > "${work}/diagnostics/decisions.json" 2>&1
  docker exec "${firewall}" nft list ruleset > "${work}/diagnostics/nft-ruleset.txt" 2>&1
  docker exec "${firewall}" cat /tmp/crowdsec-firewall-bouncer.log \
    > "${work}/diagnostics/firewall-bouncer.log" 2>&1
  docker inspect "${engine}" "${firewall}" > "${work}/diagnostics/container-inspect.json" 2>&1
  docker rm -f "${firewall}" "${engine}" >/dev/null 2>&1
  docker network rm "${network}" >/dev/null 2>&1
  docker volume rm "${volume}" >/dev/null 2>&1
  echo "Disposable nftables integration diagnostics: ${work}/diagnostics"
  exit "$result"
}
trap 'finish $?' EXIT

dist="${OUTPUT}/dist"
archive="$(find "$dist" -maxdepth 1 -type f -name 'crowdsec-firewall-bouncer-*.tar.gz' -print -quit)"
test -n "$archive"
(cd "$dist" && sha256sum -c "$(basename "$archive").sha256")
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' RETURN 2>/dev/null || true
mkdir -p "$tmp/unpacked"
tar -xzf "$archive" -C "$tmp/unpacked"
rootfs="$tmp/unpacked/rootfs"
binary="$rootfs/usr/local/bin/crowdsec-firewall-bouncer"
config="$rootfs/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
test -x "$binary"
test -s "$config"

docker pull "$CROWDSEC_ENGINE_IMAGE"
docker pull "$CURL_TEST_IMAGE"
docker pull "$FIREWALL_TEST_IMAGE"

docker network create --driver bridge --ipv6 \
  --subnet 172.31.240.0/24 --gateway 172.31.240.1 \
  --subnet fd42:4242:4242::/64 --gateway fd42:4242:4242::1 \
  "$network" >/dev/null
docker volume create "$volume" >/dev/null

echo "Starting isolated Forge CrowdSec Engine/LAPI."
docker run --detach \
  --name "$engine" \
  --network "$network" \
  --network-alias crowdsec \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=32m,uid=65532,gid=65532,mode=0750 \
  --mount "type=volume,src=$volume,dst=/var/lib/crowdsec/data" \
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
    echo "CrowdSec Engine exited before LAPI became ready." >&2
    docker logs "$engine" >&2 || true
    exit 1
  fi
  sleep 1
done
test "$ready" = "1" || { docker logs "$engine" >&2 || true; echo "LAPI did not become ready." >&2; exit 1; }

docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers add forge-firewall-runtime -k "$bouncer_key" >/dev/null

echo "Starting a disposable Linux network namespace to host the real Forge binary."
docker run --detach \
  --name "$firewall" \
  --network "$network" \
  --network-alias firewall \
  --ip "$firewall_v4" \
  --ip6 "$firewall_v6" \
  --cap-add=NET_ADMIN \
  --security-opt=no-new-privileges \
  "$FIREWALL_TEST_IMAGE" sleep infinity >/dev/null

docker exec "$firewall" apt-get update -qq
docker exec "$firewall" apt-get install -y -qq --no-install-recommends nftables busybox-static ca-certificates >/dev/null
docker cp "$binary" "$firewall:/usr/local/bin/crowdsec-firewall-bouncer"
docker cp "$config" "$firewall:/etc/crowdsec-firewall-bouncer.yaml"

# Atlas owns the tables and the packet-filter rules. In set-only mode the
# bouncer creates/reuses the timed decision sets inside these existing tables.
docker exec "$firewall" nft add table ip crowdsec
docker exec "$firewall" nft add table ip6 crowdsec6

sed -i 's|^api_url: .*|api_url: http://crowdsec:8080/|' "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
sed -i "s|^api_key: .*|api_key: \"$bouncer_key\"|" "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
sed -i 's/^update_frequency: .*/update_frequency: 1s/' "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
docker cp "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml" "$firewall:/etc/crowdsec-firewall-bouncer.yaml"

echo "Starting the actual statically linked Forge Firewall Bouncer."
docker exec -d "$firewall" sh -c \
  'exec /usr/local/bin/crowdsec-firewall-bouncer -c /etc/crowdsec-firewall-bouncer.yaml >/tmp/crowdsec-firewall-bouncer.log 2>&1'

sets_ready=0
for attempt in $(seq 1 40); do
  if docker exec "$firewall" nft list set ip crowdsec crowdsec-blacklists >/dev/null 2>&1 \
    && docker exec "$firewall" nft list set ip6 crowdsec6 crowdsec6-blacklists >/dev/null 2>&1; then
    sets_ready=1
    break
  fi
  if ! docker exec "$firewall" pgrep -f crowdsec-firewall-bouncer >/dev/null 2>&1; then
    docker exec "$firewall" cat /tmp/crowdsec-firewall-bouncer.log >&2 || true
    exit 1
  fi
  sleep 0.5
done
test "$sets_ready" = "1" || {
  docker exec "$firewall" cat /tmp/crowdsec-firewall-bouncer.log >&2 || true
  echo "The bouncer did not create/reuse both timed nftables sets." >&2
  exit 1
}

docker exec "$firewall" nft add chain ip crowdsec atlas_input '{ type filter hook input priority 0; policy accept; }'
docker exec "$firewall" nft add rule ip crowdsec atlas_input ip saddr @crowdsec-blacklists counter drop
docker exec "$firewall" nft add chain ip6 crowdsec6 atlas_input '{ type filter hook input priority 0; policy accept; }'
docker exec "$firewall" nft add rule ip6 crowdsec6 atlas_input ip6 saddr @crowdsec6-blacklists counter drop

docker exec "$firewall" sh -c 'mkdir -p /www && printf "forge-firewall-ok\n" >/www/index.html && busybox httpd -f -p 8080 -h /www >/tmp/httpd.log 2>&1' &
server_wait=0
for attempt in $(seq 1 30); do
  status="$(docker run --rm --network "$network" --ip "$allowed_v4" --ip6 "$allowed_v6" "$CURL_TEST_IMAGE" \
    --silent --show-error --max-time 2 --output /dev/null --write-out '%{http_code}' \
    "http://$firewall_v4:8080/" 2>/dev/null || true)"
  if [ "$status" = "200" ]; then server_wait=1; break; fi
  sleep 0.5
done
test "$server_wait" = "1" || { echo "Disposable HTTP test endpoint did not become ready." >&2; exit 1; }

request_status() {
  local source_v4="$1" source_v6="$2" url="$3" result
  result="$(docker run --rm --network "$network" --ip "$source_v4" --ip6 "$source_v6" "$CURL_TEST_IMAGE" \
    --silent --show-error --max-time 3 --output /dev/null --write-out '%{http_code}' "$url" 2>/dev/null)" || result="000"
  printf '%s' "$result"
}

# Establish the clean-source baseline for both address families.
test "$(request_status "$allowed_v4" "$allowed_v6" "http://$firewall_v4:8080/")" = "200"
test "$(request_status "$allowed_v4" "$allowed_v6" "http://[$firewall_v6]:8080/")" = "200"

echo "Adding IPv4 and IPv6 ban decisions through the live LAPI."
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip "$blocked_v4" --duration 5m --type ban --reason forge-firewall-runtime-test >/dev/null
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip "$blocked_v6" --duration 5m --type ban --reason forge-firewall-runtime-test >/dev/null

decisions_ready=0
for attempt in $(seq 1 90); do
  v4="$(docker exec "$firewall" nft list set ip crowdsec crowdsec-blacklists 2>/dev/null || true)"
  v6="$(docker exec "$firewall" nft list set ip6 crowdsec6 crowdsec6-blacklists 2>/dev/null || true)"
  if grep -Fq "$blocked_v4" <<<"$v4" && grep -Fq "$blocked_v6" <<<"$v6"; then
    decisions_ready=1
    break
  fi
  sleep 1
done
test "$decisions_ready" = "1" || {
  docker exec "$firewall" cat /tmp/crowdsec-firewall-bouncer.log >&2 || true
  echo "The bouncer did not propagate both ban decisions into nftables." >&2
  exit 1
}

v4_banned_status="$(request_status "$blocked_v4" "$blocked_v6" "http://$firewall_v4:8080/")"
v6_banned_status="$(request_status "$blocked_v4" "$blocked_v6" "http://[$firewall_v6]:8080/")"
test "$v4_banned_status" = "000" || { echo "Banned IPv4 source was not dropped (HTTP $v4_banned_status)." >&2; exit 1; }
test "$v6_banned_status" = "000" || { echo "Banned IPv6 source was not dropped (HTTP $v6_banned_status)." >&2; exit 1; }

# Verify an unrelated IPv4/IPv6 source still reaches the local service.
test "$(request_status "$allowed_v4" "$allowed_v6" "http://$firewall_v4:8080/")" = "200"
test "$(request_status "$allowed_v4" "$allowed_v6" "http://[$firewall_v6]:8080/")" = "200"

echo "Deleting the bans through LAPI and verifying set removal/unblock."
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions delete --ip "$blocked_v4" >/dev/null
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions delete --ip "$blocked_v6" >/dev/null

removed=0
for attempt in $(seq 1 90); do
  v4="$(docker exec "$firewall" nft list set ip crowdsec crowdsec-blacklists 2>/dev/null || true)"
  v6="$(docker exec "$firewall" nft list set ip6 crowdsec6 crowdsec6-blacklists 2>/dev/null || true)"
  if ! grep -Fq "$blocked_v4" <<<"$v4" && ! grep -Fq "$blocked_v6" <<<"$v6"; then
    removed=1
    break
  fi
  sleep 1
done
test "$removed" = "1" || { echo "The bouncer did not remove deleted decisions from nftables." >&2; exit 1; }

test "$(request_status "$blocked_v4" "$blocked_v6" "http://$firewall_v4:8080/")" = "200"
test "$(request_status "$blocked_v4" "$blocked_v6" "http://[$firewall_v6]:8080/")" = "200"

echo "PASS: real Forge Firewall Bouncer synchronized IPv4+IPv6 ban and delete decisions."
echo "PASS: banned clients were dropped at nftables input; clean clients returned HTTP 200."
echo "PASS: Atlas-owned tables/rules remained in place while the bouncer managed timed sets."
