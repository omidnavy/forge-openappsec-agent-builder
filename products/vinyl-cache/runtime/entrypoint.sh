#!/bin/sh
set -eu

test -r "$VCL_FILE" || {
    echo "Sonyl cannot read VCL_FILE: $VCL_FILE" >&2
    exit 66
}

mkdir -p "$VINYL_WORKDIR" "$(dirname "$VINYL_CLI_SECRET_FILE")"
test -w "$VINYL_WORKDIR" || {
    echo "Sonyl workdir is not writable: $VINYL_WORKDIR" >&2
    exit 73
}

# Vinyl Cache compiles VCL into a shared object at runtime. Temporary compile
# output therefore lives in the same executable workdir, not on a noexec /tmp.
export TMPDIR="$VINYL_WORKDIR"

if [ ! -s "$VINYL_CLI_SECRET_FILE" ]; then
    umask 077
    secret_tmp="$VINYL_CLI_SECRET_FILE.tmp"
    dd if=/dev/urandom of="$secret_tmp" bs=32 count=1 status=none
    mv "$secret_tmp" "$VINYL_CLI_SECRET_FILE"
fi

exec /usr/sbin/vinyld \
    -F \
    -j none \
    -a "$LISTEN_ADDRESS" \
    -f "$VCL_FILE" \
    -s "malloc,$CACHE_SIZE" \
    -n "$VINYL_WORKDIR" \
    -T 127.0.0.1:6082 \
    -S "$VINYL_CLI_SECRET_FILE"
