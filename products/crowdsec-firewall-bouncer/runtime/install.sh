#!/usr/bin/env bash
set -Eeuo pipefail
BUNDLE_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
ROOTFS="$BUNDLE_DIR/rootfs"
DESTDIR="$(printenv DESTDIR || true)"
if [[ -z "$DESTDIR" && "$(id -u)" -ne 0 ]]; then echo "Run as root, or set DESTDIR for a staging install." >&2; exit 1; fi
install -D -m 0755 "$ROOTFS/usr/local/bin/crowdsec-firewall-bouncer" "$DESTDIR/usr/local/bin/crowdsec-firewall-bouncer"
install -D -m 0644 "$ROOTFS/etc/systemd/system/crowdsec-firewall-bouncer.service" "$DESTDIR/etc/systemd/system/crowdsec-firewall-bouncer.service"
install -D -m 0644 "$ROOTFS/usr/share/forge/crowdsec-firewall-bouncer/source.lock" "$DESTDIR/usr/share/forge/crowdsec-firewall-bouncer/source.lock"
install -D -m 0644 "$ROOTFS/usr/share/forge/crowdsec-firewall-bouncer/metadata.json" "$DESTDIR/usr/share/forge/crowdsec-firewall-bouncer/metadata.json"
install -D -m 0644 "$ROOTFS/usr/share/forge/crowdsec-firewall-bouncer/README.md" "$DESTDIR/usr/share/forge/crowdsec-firewall-bouncer/README.md"
mkdir -p "$DESTDIR/usr/share/licenses/forge/crowdsec-firewall-bouncer"
cp -a "$ROOTFS/usr/share/licenses/forge/crowdsec-firewall-bouncer/." "$DESTDIR/usr/share/licenses/forge/crowdsec-firewall-bouncer/"
CONFIG="$DESTDIR/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml"
ENV_FILE="$DESTDIR/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.env"
if [[ ! -e "$CONFIG" ]]; then install -D -m 0600 "$ROOTFS/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml" "$CONFIG"; fi
if [[ ! -e "$ENV_FILE" ]]; then install -D -m 0600 "$ROOTFS/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.env" "$ENV_FILE"; fi
if [[ -z "$DESTDIR" ]] && command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload; fi
cat <<'NOTICE'
Installed the static host binary and systemd unit.
The service was NOT enabled or started. Configure API_URL/API_KEY and verify
the Atlas-owned IPv4/IPv6 nftables tables and sets before enabling it.
NOTICE
