#!/usr/bin/env bash
set -Eeuo pipefail
DESTDIR="$(printenv DESTDIR || true)"
if [[ -z "$DESTDIR" && "$(id -u)" -ne 0 ]]; then echo "Run as root, or set DESTDIR for a staging uninstall." >&2; exit 1; fi
if [[ -z "$DESTDIR" ]] && command -v systemctl >/dev/null 2>&1; then systemctl disable --now crowdsec-firewall-bouncer.service 2>/dev/null || true; fi
rm -f "$DESTDIR/usr/local/bin/crowdsec-firewall-bouncer"
rm -f "$DESTDIR/etc/systemd/system/crowdsec-firewall-bouncer.service"
rm -rf "$DESTDIR/usr/share/forge/crowdsec-firewall-bouncer"
rm -rf "$DESTDIR/usr/share/licenses/forge/crowdsec-firewall-bouncer"
if [[ -z "$DESTDIR" ]] && command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload; fi
echo "Removed the bouncer binary and unit. Configuration and host firewall policy were preserved."
