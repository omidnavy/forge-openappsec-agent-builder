#!/usr/bin/env bash
set -Eeuo pipefail

product="$1"
output="$2"

case "$product" in
  crowdsec-firewall-bouncer)
    binary="crowdsec-firewall-bouncer"
    version="v0.0.38"
    ;;
  crowdsec-ebpf-bouncer)
    binary="crowdsec-ebpf-bouncer"
    version="0.0.0-20250917+ccbaff2"
    ;;
  *)
    echo "Unsupported product: $product" >&2
    exit 2
    ;;
esac

dist="$output/dist"
archive="$(find "$dist" -maxdepth 1 -type f -name '*.tar.gz' -print -quit)"
test -n "$archive"
checksum="$archive.sha256"
test -s "$checksum"
(cd "$dist" && sha256sum -c "$(basename "$checksum")")

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/unpacked" "$tmp/stage"
tar -xzf "$archive" -C "$tmp/unpacked"
bundle="$tmp/unpacked"
rootfs="$bundle/rootfs"

test -x "$bundle/install.sh"
test -x "$bundle/uninstall.sh"
bash -n "$bundle/install.sh"
bash -n "$bundle/uninstall.sh"
test -x "$rootfs/usr/local/bin/$binary"
test -s "$rootfs/usr/share/forge/$product/source.lock"
test -s "$rootfs/usr/share/forge/$product/metadata.json"
test -s "$rootfs/usr/share/forge/$product/README.md"
test -s "$rootfs/etc/systemd/system/$product.service"
test -s "$rootfs/etc/crowdsec/bouncers/$product.yaml"

readelf -h "$rootfs/usr/local/bin/$binary" >/dev/null
if readelf -l "$rootfs/usr/local/bin/$binary" | grep -q INTERP; then
  echo "Host binary unexpectedly has a dynamic ELF interpreter." >&2
  exit 1
fi
if readelf -d "$rootfs/usr/local/bin/$binary" 2>/dev/null | grep -q NEEDED; then
  echo "Host binary unexpectedly depends on shared libraries." >&2
  exit 1
fi

jq -e --arg product "$product" --arg version "$version" \
  '.product == $product and .version == $version and .artifact.kind == "host-native-bundle" and .artifact.runtimeContainerRequired == false' \
  "$rootfs/usr/share/forge/$product/metadata.json" >/dev/null

if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$rootfs/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^api_key: ""
if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^[[:space:]]+set-only: true$' "$config"
  grep -Eq '^[[:space:]]+enabled: true$' "$config"
  grep -Eq '^[[:space:]]+ipv4:$' "$config"
  grep -Eq '^[[:space:]]+ipv6:$' "$config"
  grep -Fq 'CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
else
  development="$output/development/$product"
  test -s "$development/xdp_bpfel.o"
  test -s "$development/xdp_bpfeb.o"
  readelf -h "$development/xdp_bpfel.o" >/dev/null
  readelf -h "$development/xdp_bpfeb.o" >/dev/null
  grep -Fq '"ipv6"' "$rootfs/usr/share/forge/$product/metadata.json"
  grep -Fq 'CAP_BPF CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
  grep -Fq '16,777,216' "$tmp/stage/usr/share/forge/$product/README.md"
fi

echo "PASS: $product $version host-native bundle, static binary, metadata, secret boundary and DESTDIR installer."
 "$config"
  grep -Eq '^api_url: http://127\.0\.0\.1:8080/
if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^[[:space:]]+set-only: true$' "$config"
  grep -Eq '^[[:space:]]+enabled: true$' "$config"
  grep -Eq '^[[:space:]]+ipv4:$' "$config"
  grep -Eq '^[[:space:]]+ipv6:$' "$config"
  grep -Fq 'CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
else
  development="$output/development/$product"
  test -s "$development/xdp_bpfel.o"
  test -s "$development/xdp_bpfeb.o"
  readelf -h "$development/xdp_bpfel.o" >/dev/null
  readelf -h "$development/xdp_bpfeb.o" >/dev/null
  grep -Fq '"ipv6"' "$rootfs/usr/share/forge/$product/metadata.json"
  grep -Fq 'CAP_BPF CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
  grep -Fq '16,777,216' "$tmp/stage/usr/share/forge/$product/README.md"
fi

echo "PASS: $product $version host-native bundle, static binary, metadata, secret boundary and DESTDIR installer."
 "$config"
  if grep -Fq '${API_' "$config"; then
    echo "Firewall Bouncer config contains an unsupported shell expansion." >&2
    exit 1
  fi
  if grep -Fq 'EnvironmentFile=' "$rootfs/etc/systemd/system/$product.service"; then
    echo "Firewall Bouncer unit still refers to an unused environment file." >&2
    exit 1
  fi
else
  if grep -Eq '^API_KEY=.+
if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^[[:space:]]+set-only: true$' "$config"
  grep -Eq '^[[:space:]]+enabled: true$' "$config"
  grep -Eq '^[[:space:]]+ipv4:$' "$config"
  grep -Eq '^[[:space:]]+ipv6:$' "$config"
  grep -Fq 'CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
else
  development="$output/development/$product"
  test -s "$development/xdp_bpfel.o"
  test -s "$development/xdp_bpfeb.o"
  readelf -h "$development/xdp_bpfel.o" >/dev/null
  readelf -h "$development/xdp_bpfeb.o" >/dev/null
  grep -Fq '"ipv6"' "$rootfs/usr/share/forge/$product/metadata.json"
  grep -Fq 'CAP_BPF CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
  grep -Fq '16,777,216' "$tmp/stage/usr/share/forge/$product/README.md"
fi

echo "PASS: $product $version host-native bundle, static binary, metadata, secret boundary and DESTDIR installer."
 "$rootfs/etc/crowdsec/bouncers/$product.env"; then
    echo "A non-empty API key was found in the exported artifact." >&2
    exit 1
  fi
fi

DESTDIR="$tmp/stage" bash "$bundle/install.sh"
test -x "$tmp/stage/usr/local/bin/$binary"
test -s "$tmp/stage/etc/systemd/system/$product.service"
test -s "$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  test "$(stat -c '%a' "$tmp/stage/etc/crowdsec/bouncers/$product.yaml")" = "600"
  test ! -e "$tmp/stage/etc/crowdsec/bouncers/$product.env"
else
  test -s "$tmp/stage/etc/crowdsec/bouncers/$product.env"
  grep -Eq '^API_KEY=
if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^[[:space:]]+set-only: true$' "$config"
  grep -Eq '^[[:space:]]+enabled: true$' "$config"
  grep -Eq '^[[:space:]]+ipv4:$' "$config"
  grep -Eq '^[[:space:]]+ipv6:$' "$config"
  grep -Fq 'CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
else
  development="$output/development/$product"
  test -s "$development/xdp_bpfel.o"
  test -s "$development/xdp_bpfeb.o"
  readelf -h "$development/xdp_bpfel.o" >/dev/null
  readelf -h "$development/xdp_bpfeb.o" >/dev/null
  grep -Fq '"ipv6"' "$rootfs/usr/share/forge/$product/metadata.json"
  grep -Fq 'CAP_BPF CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
  grep -Fq '16,777,216' "$tmp/stage/usr/share/forge/$product/README.md"
fi

echo "PASS: $product $version host-native bundle, static binary, metadata, secret boundary and DESTDIR installer."
 "$tmp/stage/etc/crowdsec/bouncers/$product.env"
fi

if [[ "$product" == "crowdsec-firewall-bouncer" ]]; then
  config="$tmp/stage/etc/crowdsec/bouncers/$product.yaml"
  grep -Eq '^[[:space:]]+set-only: true$' "$config"
  grep -Eq '^[[:space:]]+enabled: true$' "$config"
  grep -Eq '^[[:space:]]+ipv4:$' "$config"
  grep -Eq '^[[:space:]]+ipv6:$' "$config"
  grep -Fq 'CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
else
  development="$output/development/$product"
  test -s "$development/xdp_bpfel.o"
  test -s "$development/xdp_bpfeb.o"
  readelf -h "$development/xdp_bpfel.o" >/dev/null
  readelf -h "$development/xdp_bpfeb.o" >/dev/null
  grep -Fq '"ipv6"' "$rootfs/usr/share/forge/$product/metadata.json"
  grep -Fq 'CAP_BPF CAP_NET_ADMIN' "$tmp/stage/etc/systemd/system/$product.service"
  grep -Fq '16,777,216' "$tmp/stage/usr/share/forge/$product/README.md"
fi

echo "PASS: $product $version host-native bundle, static binary, metadata, secret boundary and DESTDIR installer."
