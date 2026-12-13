#!/usr/bin/env bash
set -Eeuo pipefail
PRODUCT=crowdsec-firewall-bouncer
LOCK=/forge-product/source.lock
WORK=/tmp/forge-crowdsec-firewall-bouncer
OUT=/opt/forge/artifacts
BUNDLE="$OUT/$PRODUCT-bundle"
ROOTFS="$BUNDLE/rootfs"
DEVELOPMENT="$OUT/development/$PRODUCT"
GO_VERSION="$GO_VERSION"
GO_BUILDER_IMAGE="$GO_BUILDER_IMAGE"
CPU_TARGET="$CPU_TARGET"
VERSION=v0.0.38
COMMIT=20bd97a219259190229261b601e9f722178ac40d
BUILD_TIMESTAMP=2026-09-29_08:45:04
log() { printf '[forge-%s] %s\n' "$PRODUCT" "$*"; }
die() { printf '[forge-%s] ERROR: %s\n' "$PRODUCT" "$*" >&2; exit 1; }
[[ "$CPU_TARGET" == generic ]] || die "Only generic x86-64 is defined in this reference phase."
[[ "$(go env GOVERSION)" == "go$GO_VERSION" ]] || die "Unexpected Go toolchain."
[[ "$(go env CGO_ENABLED)" == 0 ]] || die "CGO must remain disabled."
grep -Fq "\"commit\": \"$COMMIT\"" "$LOCK"
grep -Fq "\"goBuilderImage\": \"$GO_BUILDER_IMAGE\"" "$LOCK"
rm -rf "$WORK" "$OUT"
mkdir -p "$WORK/source" "$DEVELOPMENT" "$ROOTFS" "$OUT/dist" "/opt/forge/licenses/$PRODUCT/third-party"
git -C "$WORK/source" init --quiet
git -C "$WORK/source" remote add origin https://github.com/crowdsecurity/cs-firewall-bouncer.git
git -C "$WORK/source" fetch --quiet --depth=1 origin "refs/tags/$VERSION:refs/tags/$VERSION"
git -C "$WORK/source" checkout --quiet --detach "refs/tags/$VERSION"
[[ "$(git -C "$WORK/source" rev-parse HEAD)" == "$COMMIT" ]] || die "Upstream tag does not resolve to the locked commit."
cd "$WORK/source"
[[ "$(sed -n 's/^go //p' go.mod | head -n1)" == "1.25.2" ]] || die "Unexpected upstream Go module baseline."
go mod download
go mod verify
make build DOCKER_BUILD=1 BUILD_VERSION="$VERSION" BUILD_TIMESTAMP="$BUILD_TIMESTAMP" BUILD_TAG="$COMMIT"
make test DOCKER_BUILD=1 BUILD_VERSION="$VERSION" BUILD_TIMESTAMP="$BUILD_TIMESTAMP" BUILD_TAG="$COMMIT"
BIN="$WORK/source/crowdsec-firewall-bouncer"
[[ -s "$BIN" ]] || die "Expected binary was not produced."
readelf -h "$BIN" >/dev/null
if readelf -l "$BIN" | grep -q INTERP; then die "Binary unexpectedly has a dynamic ELF interpreter."; fi
if readelf -d "$BIN" 2>/dev/null | grep -q NEEDED; then die "Binary unexpectedly has dynamic dependencies."; fi
go version -m "$BIN" > "$DEVELOPMENT/build-info.txt"
go list -m all > "$DEVELOPMENT/go-modules.txt"
cp go.mod "$DEVELOPMENT/go.mod"
cp go.sum "$DEVELOPMENT/go.sum"
git archive --format=tar.gz --output="$DEVELOPMENT/upstream-source.tar.gz" "$COMMIT"
install -D -m 0755 "$BIN" "$ROOTFS/usr/local/bin/crowdsec-firewall-bouncer"
install -D -m 0644 /forge-product/runtime/crowdsec-firewall-bouncer.yaml "$ROOTFS/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
install -D -m 0600 /forge-product/runtime/crowdsec-firewall-bouncer.env "$ROOTFS/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.env"
install -D -m 0644 /forge-product/runtime/crowdsec-firewall-bouncer.service "$ROOTFS/etc/systemd/system/crowdsec-firewall-bouncer.service"
install -D -m 0644 LICENSE "$ROOTFS/usr/share/licenses/forge/$PRODUCT/LICENSE"
install -D -m 0644 "$LOCK" "$ROOTFS/usr/share/forge/$PRODUCT/source.lock"
install -D -m 0644 /forge-product/README.md "$ROOTFS/usr/share/forge/$PRODUCT/README.md"
install -D -m 0644 LICENSE "/opt/forge/licenses/$PRODUCT/LICENSE"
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
  "source": {"repository": "https://github.com/crowdsecurity/cs-firewall-bouncer", "tag": "$VERSION", "commit": "$COMMIT"},
  "target": {"platform": "linux/amd64", "architecture": "amd64", "cpuTarget": "$CPU_TARGET"},
  "artifact": {"kind": "host-native-bundle", "format": "tar.gz", "runtimeContainerRequired": false},
  "build": {"goVersion": "$GO_VERSION", "goBuilderImage": "$GO_BUILDER_IMAGE", "cgoEnabled": false, "unitTests": "make test: passed"},
  "runtime": {"backend": "nftables", "ipv4": true, "ipv6": true, "setOnly": true, "apiKeyEmbedded": false, "serviceEnabledByInstaller": false}
}
EOF
install -D -m 0644 "$OUT/metadata.json" "$ROOTFS/usr/share/forge/$PRODUCT/metadata.json"
cp "$LOCK" "$DEVELOPMENT/source.lock"
cp /forge-product/README.md "$DEVELOPMENT/README.md"
cp -a /opt/forge/licenses "$OUT/licenses"
tar -czf "$OUT/dist/$PRODUCT-$VERSION-linux-amd64-generic.tar.gz" -C "$BUNDLE" .
(cd "$OUT/dist" && sha256sum "$PRODUCT-$VERSION-linux-amd64-generic.tar.gz" > "$PRODUCT-$VERSION-linux-amd64-generic.tar.gz.sha256")
log "Built static host-native bundle; it is not an OCI runtime image."
