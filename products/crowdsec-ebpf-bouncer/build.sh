#!/usr/bin/env bash
set -Eeuo pipefail
PRODUCT=crowdsec-ebpf-bouncer
LOCK=/forge-product/source.lock
WORK=/tmp/forge-crowdsec-ebpf-bouncer
OUT=/opt/forge/artifacts
BUNDLE="$OUT/$PRODUCT-bundle"
ROOTFS="$BUNDLE/rootfs"
DEVELOPMENT="$OUT/development/$PRODUCT"
GO_VERSION="$GO_VERSION"
GO_BUILDER_IMAGE="$GO_BUILDER_IMAGE"
DEBIAN_SNAPSHOT="$DEBIAN_SNAPSHOT"
CPU_TARGET="$CPU_TARGET"
VERSION=0.0.0-20250917+ccbaff2
COMMIT=ccbaff2a9d2b36f773e04a50f975c961f8c51138
BUILD_TIMESTAMP=2025-09-17_16:13:55
log() { printf '[forge-%s] %s\n' "$PRODUCT" "$*"; }
die() { printf '[forge-%s] ERROR: %s\n' "$PRODUCT" "$*" >&2; exit 1; }
[[ "$CPU_TARGET" == generic ]] || die "Only generic x86-64 is defined in this reference phase."
[[ "$(go env GOVERSION)" == "go$GO_VERSION" ]] || die "Unexpected Go toolchain."
[[ "$(go env CGO_ENABLED)" == 0 ]] || die "CGO must remain disabled."
grep -Fq "\"commit\": \"$COMMIT\"" "$LOCK"
grep -Fq "\"goBuilderImage\": \"$GO_BUILDER_IMAGE\"" "$LOCK"
grep -Fq "\"debianSnapshot\": \"$DEBIAN_SNAPSHOT\"" "$LOCK"

rm -rf "$WORK" "$OUT"
mkdir -p "$WORK/source" "$DEVELOPMENT" "$ROOTFS" "$OUT/dist" "/opt/forge/licenses/$PRODUCT/third-party"
git -C "$WORK/source" init --quiet
git -C "$WORK/source" remote add origin https://github.com/crowdsecurity/cs-ebpf-bouncer.git
git -C "$WORK/source" fetch --quiet --depth=1 origin "$COMMIT"
git -C "$WORK/source" checkout --quiet --detach FETCH_HEAD
[[ "$(git -C "$WORK/source" rev-parse HEAD)" == "$COMMIT" ]] || die "Upstream commit mismatch."

cd "$WORK/source"
[[ "$(sed -n 's/^go //p' go.mod | head -n1)" == "1.24.1" ]] || die "Unexpected upstream Go module baseline."
grep -Fq 'toolchain go1.24.4' go.mod || die "Unexpected upstream Go toolchain directive."
test -s bpf/xdp_block_and_stats.c
grep -Fq 'ETH_P_IP' bpf/xdp_block_and_stats.c
if grep -Fq 'ETH_P_IPV6' bpf/xdp_block_and_stats.c; then die "Source changed: IPv6 appears in the currently locked XDP program."; fi

go mod download
go mod verify

# Debian places x86 UAPI asm headers in its multiarch include directory.
# Clang's BPF target does not automatically search that host path.
if [[ ! -e /usr/include/asm ]]; then
  [[ -d /usr/include/x86_64-linux-gnu/asm ]] || die "Debian x86_64 UAPI asm headers are missing."
  ln -s x86_64-linux-gnu/asm /usr/include/asm
fi

make build BUILD_VERSION="$VERSION" BUILD_TIMESTAMP="$BUILD_TIMESTAMP" BUILD_TAG="$COMMIT"
make test BUILD_VERSION="$VERSION" BUILD_TIMESTAMP="$BUILD_TIMESTAMP" BUILD_TAG="$COMMIT"

BIN="$WORK/source/crowdsec-ebpf-bouncer"
[[ -s "$BIN" ]] || die "Expected binary was not produced."
[[ -s pkg/xdp/xdp_bpfel.o ]] || die "Little-endian BPF object was not generated."
[[ -s pkg/xdp/xdp_bpfeb.o ]] || die "Big-endian BPF object was not generated."
readelf -h "$BIN" >/dev/null
if readelf -l "$BIN" | grep -q INTERP; then die "Binary unexpectedly has a dynamic ELF interpreter."; fi
if readelf -d "$BIN" 2>/dev/null | grep -q NEEDED; then die "Binary unexpectedly has dynamic dependencies."; fi
readelf -h pkg/xdp/xdp_bpfel.o > "$DEVELOPMENT/xdp-bpfel-elf-header.txt"
readelf -h pkg/xdp/xdp_bpfeb.o > "$DEVELOPMENT/xdp-bpfeb-elf-header.txt"
llvm-objdump -h pkg/xdp/xdp_bpfel.o > "$DEVELOPMENT/xdp-bpfel-sections.txt"
llvm-objdump -h pkg/xdp/xdp_bpfeb.o > "$DEVELOPMENT/xdp-bpfeb-sections.txt"
cp pkg/xdp/xdp_bpfel.o "$DEVELOPMENT/xdp_bpfel.o"
cp pkg/xdp/xdp_bpfeb.o "$DEVELOPMENT/xdp_bpfeb.o"
go version -m "$BIN" > "$DEVELOPMENT/build-info.txt"
go list -m all > "$DEVELOPMENT/go-modules.txt"
cp go.mod "$DEVELOPMENT/go.mod"
cp go.sum "$DEVELOPMENT/go.sum"
git archive --format=tar.gz --output="$DEVELOPMENT/upstream-source.tar.gz" "$COMMIT"

install -D -m 0755 "$BIN" "$ROOTFS/usr/local/bin/crowdsec-ebpf-bouncer"
install -D -m 0644 /forge-product/runtime/crowdsec-ebpf-bouncer.yaml "$ROOTFS/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.yaml"
install -D -m 0600 /forge-product/runtime/crowdsec-ebpf-bouncer.env "$ROOTFS/etc/crowdsec/bouncers/crowdsec-ebpf-bouncer.env"
install -D -m 0644 /forge-product/runtime/crowdsec-ebpf-bouncer.service "$ROOTFS/etc/systemd/system/crowdsec-ebpf-bouncer.service"
install -D -m 0644 LICENSE.MIT "$ROOTFS/usr/share/licenses/forge/$PRODUCT/LICENSE.MIT"
install -D -m 0644 LICENSE.GPL "$ROOTFS/usr/share/licenses/forge/$PRODUCT/LICENSE.GPL"
install -D -m 0644 "$LOCK" "$ROOTFS/usr/share/forge/$PRODUCT/source.lock"
install -D -m 0644 /forge-product/README.md "$ROOTFS/usr/share/forge/$PRODUCT/README.md"
install -D -m 0644 LICENSE.MIT "/opt/forge/licenses/$PRODUCT/LICENSE.MIT"
install -D -m 0644 LICENSE.GPL "/opt/forge/licenses/$PRODUCT/LICENSE.GPL"
install -D -m 0755 /forge-product/runtime/install.sh "$BUNDLE/install.sh"
install -D -m 0755 /forge-product/runtime/uninstall.sh "$BUNDLE/uninstall.sh"

while IFS='|' read -r module module_dir; do
  [[ -d "$module_dir" ]] || continue
  module_file="$(printf '%s' "$module" | tr '/@' '__')"
  for pattern in LICENSE LICENSE.* COPYING COPYING.* NOTICE NOTICE.*; do
    for license_file in "$module_dir/"$pattern; do
      [[ -f "$license_file" ]] || continue
      cp "$license_file" "/opt/forge/licenses/$PRODUCT/third-party/$module_file-$(basename "$license_file")"
    done
  done
done < <(go list -m -f '{{.Path}}@{{.Version}}|{{.Dir}}' all)
mkdir -p "$ROOTFS/usr/share/licenses/forge/$PRODUCT/third-party"
cp -a "/opt/forge/licenses/$PRODUCT/third-party/." "$ROOTFS/usr/share/licenses/forge/$PRODUCT/third-party/"

cat > "$OUT/metadata.json" <<EOF
{
  "schemaVersion": 1,
  "product": "$PRODUCT",
  "version": "$VERSION",
  "source": {"repository": "https://github.com/crowdsecurity/cs-ebpf-bouncer", "commit": "$COMMIT", "release": null},
  "target": {"platform": "linux/amd64", "architecture": "amd64", "cpuTarget": "$CPU_TARGET"},
  "artifact": {"kind": "host-native-bundle", "format": "tar.gz", "runtimeContainerRequired": false, "maturity": "experimental"},
  "build": {"goVersion": "$GO_VERSION", "goBuilderImage": "$GO_BUILDER_IMAGE", "debianSnapshot": "$DEBIAN_SNAPSHOT", "cgoEnabled": false, "unitTests": "make test: passed", "bpfObjectsGenerated": true},
  "runtime": {"xdp": true, "supportedIpFamilies": ["ipv4"], "unsupportedIpFamilies": ["ipv6"], "requiresKernelCapabilities": ["CAP_BPF", "CAP_NET_ADMIN"], "apiKeyEmbedded": false, "serviceEnabledByInstaller": false, "automaticFallback": false, "blacklistMapMaxEntries": 16777216, "mapPinning": false}
}
EOF
install -D -m 0644 "$OUT/metadata.json" "$ROOTFS/usr/share/forge/$PRODUCT/metadata.json"
cp "$LOCK" "$DEVELOPMENT/source.lock"
cp /forge-product/README.md "$DEVELOPMENT/README.md"
cp -a /opt/forge/licenses "$OUT/licenses"

tar -czf "$OUT/dist/$PRODUCT-$VERSION-linux-amd64-generic.tar.gz" -C "$BUNDLE" .
(cd "$OUT/dist" && sha256sum "$PRODUCT-$VERSION-linux-amd64-generic.tar.gz" > "$PRODUCT-$VERSION-linux-amd64-generic.tar.gz.sha256")
log "Built experimental IPv4-only XDP host-native bundle; runtime attach was not exercised in this build."
