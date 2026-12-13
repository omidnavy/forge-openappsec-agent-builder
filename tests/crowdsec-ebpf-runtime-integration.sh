#!/usr/bin/env bash
set -Eeuo pipefail

: "${OUTPUT:?Set OUTPUT to the exported CrowdSec eBPF Bouncer artifact directory}"
: "${CROWDSEC_ENGINE_IMAGE:?Set the digest-pinned Forge CrowdSec Engine image}"
: "${XDP_TEST_IMAGE:?Set the digest-pinned Debian/Go test image}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

suffix="$$"
engine="forge-crowdsec-xdp-engine-${suffix}"
xdp="forge-crowdsec-xdp-daemon-${suffix}"
volume="forge-crowdsec-xdp-data-${suffix}"
netns="forge-xdp-client-${suffix}"
host_if="fgt0"
peer_if="fgt1"
api_port=18080
server_ip=198.18.0.1
blocked_ip=198.18.0.2
allowed_ip=198.18.0.3
bouncer_key="$(openssl rand -hex 32)"
work="${RUNNER_TEMP}/forge-crowdsec-xdp-it-${suffix}"
tmp=""
server_pid=""

mkdir -p "${work}/diagnostics"
finish() {
  local result="$1"
  trap - EXIT
  set +e
  docker logs --timestamps "${engine}" > "${work}/diagnostics/crowdsec-engine.log" 2>&1
  docker logs --timestamps "${xdp}" > "${work}/diagnostics/xdp-bouncer.log" 2>&1
  docker inspect "${engine}" "${xdp}" > "${work}/diagnostics/container-inspect.json" 2>&1
  sudo ip -details link show dev "${host_if}" > "${work}/diagnostics/xdp-link.txt" 2>&1
  docker exec "${engine}" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json \
    > "${work}/diagnostics/bouncers.json" 2>&1
  docker exec "${engine}" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions list -o json \
    > "${work}/diagnostics/decisions.json" 2>&1
  [[ -z "$server_pid" ]] || kill "$server_pid" 2>/dev/null
  docker rm -f "${xdp}" "${engine}" >/dev/null 2>&1
  docker volume rm "${volume}" >/dev/null 2>&1
  sudo ip netns del "${netns}" >/dev/null 2>&1
  sudo ip link del "${host_if}" >/dev/null 2>&1
  [[ -z "$tmp" ]] || rm -rf "$tmp"
  echo "Disposable XDP integration diagnostics: ${work}/diagnostics"
  exit "$result"
}
trap 'finish $?' EXIT

dist="${OUTPUT}/dist"
archive="$(find "$dist" -maxdepth 1 -type f -name 'crowdsec-ebpf-bouncer-*.tar.gz' -print -quit)"
test -n "$archive"
(cd "$dist" && sha256sum -c "$(basename "$archive").sha256")
tmp="$(mktemp -d)"
mkdir -p "$tmp/unpacked" "$tmp/www"
tar -xzf "$archive" -C "$tmp/unpacked"
rootfs="$tmp/unpacked/rootfs"
binary="$rootfs/usr/local/bin/crowdsec-ebpf-bouncer"
config="$rootfs/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.yaml"
test -x "$binary"
test -s "$config"
printf 'forge-xdp-runtime-ok\n' > "$tmp/www/index.html"

docker pull "$CROWDSEC_ENGINE_IMAGE"
docker pull "$XDP_TEST_IMAGE"
docker volume create "$volume" >/dev/null

echo "Starting Forge CrowdSec Engine/LAPI on a disposable host port."
docker run --detach \
  --name "$engine" \
  --publish "127.0.0.1:${api_port}:8080" \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=32m,uid=65532,gid=65532,mode=0750 \
  --mount "type=volume,src=${volume},dst=/var/lib/crowdsec/data" \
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
    docker logs "$engine" >&2 || true
    echo "CrowdSec Engine exited before LAPI became ready." >&2
    exit 1
  fi
  sleep 1
done
test "$ready" = "1" || { docker logs "$engine" >&2 || true; echo "LAPI did not become ready." >&2; exit 1; }

docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers add forge-xdp-runtime -k "$bouncer_key" >/dev/null

echo "Creating an isolated veth ingress pair for native XDP attach."
sudo ip netns add "$netns"
sudo ip link add "$host_if" type veth peer name "$peer_if"
sudo ip link set "$peer_if" netns "$netns"
sudo ip addr add "$server_ip/24" dev "$host_if"
sudo ip link set "$host_if" up
sudo ip netns exec "$netns" ip link set lo up
sudo ip netns exec "$netns" ip addr add "$blocked_ip/24" dev "$peer_if"
sudo ip netns exec "$netns" ip addr add "$allowed_ip/24" dev "$peer_if"
sudo ip netns exec "$netns" ip link set "$peer_if" up

echo "Starting a temporary HTTP service on the host-side veth address."
sudo python3 -m http.server 18081 --bind "$server_ip" --directory "$tmp/www" \
  > "$work/diagnostics/http-server.log" 2>&1 &
server_pid="$!"

request_status() {
  local source_ip="$1" result
  result="$(sudo ip netns exec "$netns" curl --interface "$source_ip" --silent --show-error \
    --max-time 3 --output /dev/null --write-out '%{http_code}' "http://$server_ip:18081/" 2>/dev/null)" || result="000"
  printf '%s' "$result"
}

# Baseline connectivity before the XDP program is attached.
baseline=0
for attempt in $(seq 1 20); do
  if [ "$(request_status "$blocked_ip")" = "200" ] && [ "$(request_status "$allowed_ip")" = "200" ]; then
    baseline=1
    break
  fi
  sleep 0.25
done
test "$baseline" = "1" || { echo "The disposable veth HTTP path is not reachable before XDP attach." >&2; exit 1; }

# The pinned Go daemon strictly expands these variables itself. This is
# intentionally different from the Firewall Bouncer YAML parser.
sed -i "s/^interface: .*/interface: ${host_if}/" "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.yaml"
test "$(grep -c '^interface: ' "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.yaml")" = "1"

echo "Starting the actual Forge XDP daemon with only BPF and network-admin capabilities."
docker run --detach \
  --name "$xdp" \
  --network host \
  --cap-add=BPF \
  --cap-add=NET_ADMIN \
  --ulimit memlock=-1:-1 \
  --security-opt=seccomp=unconfined \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  --volume "$binary:/usr/local/bin/crowdsec-ebpf-bouncer:ro" \
  --volume "$tmp/unpacked/rootfs/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.yaml:/etc/crowdsec-ebpf-bouncer.yaml:ro" \
  --env "API_URL=http://127.0.0.1:${api_port}/" \
  --env "API_KEY=${bouncer_key}" \
  "$XDP_TEST_IMAGE" \
  /usr/local/bin/crowdsec-ebpf-bouncer -c /etc/crowdsec-ebpf-bouncer.yaml >/dev/null

attached=0
for attempt in $(seq 1 60); do
  logs="$(docker logs "$xdp" 2>&1 || true)"
  if grep -Fq "Starting crowdsec-ebpf-bouncer" <<<"$logs" \
    && sudo ip -details link show dev "$host_if" | grep -Eq 'prog/xdp id [0-9]+'; then
    attached=1
    break
  fi
  if [ "$(docker inspect --format='{{.State.Running}}' "$xdp")" != "true" ]; then
    echo "XDP daemon exited before attachment." >&2
    docker logs "$xdp" >&2 || true
    exit 1
  fi
  sleep 0.5
done
test "$attached" = "1" || {
  docker logs "$xdp" >&2 || true
  sudo ip -details link show dev "$host_if" >&2 || true
  echo "The pinned XDP program did not attach to the disposable veth in driver/native mode." >&2
  exit 1
}

echo "Adding an IPv4 ban through live LAPI and waiting for XDP enforcement."
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions add \
  --ip "$blocked_ip" --duration 5m --type ban --reason forge-xdp-runtime-test >/dev/null

blocked=0
for attempt in $(seq 1 90); do
  status="$(request_status "$blocked_ip")"
  if [ "$status" = "000" ]; then
    blocked=1
    break
  fi
  sleep 1
done
test "$blocked" = "1" || { echo "XDP did not drop packets from the banned IPv4 source." >&2; exit 1; }
test "$(request_status "$allowed_ip")" = "200"

echo "Deleting the IPv4 ban and verifying XDP unblocks the source."
docker exec "$engine" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml decisions delete --ip "$blocked_ip" >/dev/null

unblocked=0
for attempt in $(seq 1 90); do
  if [ "$(request_status "$blocked_ip")" = "200" ]; then
    unblocked=1
    break
  fi
  sleep 1
done
test "$unblocked" = "1" || { echo "XDP did not remove the deleted decision from its map." >&2; exit 1; }

echo "Stopping the daemon and verifying it detaches its process-owned XDP link."
docker stop --time 10 "$xdp" >/dev/null
attached_after_stop="$(sudo ip -details link show dev "$host_if" | grep -Eq 'prog/xdp id [0-9]+' && echo yes || echo no)"
test "$attached_after_stop" = "no" || {
  sudo ip -details link show dev "$host_if" >&2
  echo "XDP link remained attached after the daemon exited." >&2
  exit 1
}

echo "PASS: Forge eBPF Bouncer attached XDP to a disposable veth, blocked a live IPv4 ban, and unblocked it after deletion."
echo "PASS: a clean source remained reachable; daemon shutdown detached its process-owned XDP link."
