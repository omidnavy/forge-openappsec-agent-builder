#!/usr/bin/env bash
set -Eeuo pipefail

OR_PREFIX=/usr/local/openresty
TEST_ROOT=/tmp/forge-crowdsec-openresty-test
NGINX="$OR_PREFIX/nginx/sbin/nginx"
MOCK=/usr/share/forge/tests/mock_lapi.py
mkdir -p "$TEST_ROOT"

mock_pid=""
nginx_pid=""
cleanup() {
    if [ -n "$nginx_pid" ]; then
        kill "$nginx_pid" >/dev/null 2>&1 || true
        wait "$nginx_pid" 2>/dev/null || true
    fi
    if [ -n "$mock_pid" ]; then
        kill "$mock_pid" >/dev/null 2>&1 || true
        wait "$mock_pid" 2>/dev/null || true
    fi
}
trap cleanup EXIT

cat > "$TEST_ROOT/nginx.conf" <<'EOF'
worker_processes 1;
error_log stderr info;
pid /tmp/forge-crowdsec-openresty-test/nginx.pid;

events {
    worker_connections 128;
}

http {
    include /usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf;

    server {
        listen 127.0.0.1:18080;
        set_real_ip_from 127.0.0.1;
        real_ip_header X-Forwarded-For;

        location / {
            content_by_lua_block {
                ngx.say("allowed")
            }
        }
    }
}
EOF

# First validate the shipped disabled-by-default configuration as delivered.
"$NGINX" -p "$OR_PREFIX/nginx/" -c "$TEST_ROOT/nginx.conf" -t

# The only enabled credential is ephemeral and exists solely in this test container.
cat > /etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf <<'EOF'
ENABLED=true
API_URL=http://127.0.0.1:18081
API_KEY=forge-test-key
CACHE_EXPIRATION=1
BOUNCING_ON_TYPE=ban
FALLBACK_REMEDIATION=ban
REQUEST_TIMEOUT=3000
UPDATE_FREQUENCY=10
MODE=live
BAN_TEMPLATE_PATH=/var/lib/crowdsec/lua/templates/ban.html
SSL_VERIFY=true
EOF

python3 "$MOCK" > "$TEST_ROOT/mock-lapi.log" 2>&1 &
mock_pid="$!"

"$NGINX" -p "$OR_PREFIX/nginx/" -c "$TEST_ROOT/nginx.conf" -t
"$NGINX" -p "$OR_PREFIX/nginx/" -c "$TEST_ROOT/nginx.conf" -g 'daemon off;' > "$TEST_ROOT/nginx.log" 2>&1 &
nginx_pid="$!"

ready=0
attempt=0
while [ "$attempt" -lt 40 ]; do
    status="$(curl --silent --show-error --max-time 1 -o "$TEST_ROOT/ready.txt" -w '%{http_code}' \
        -H 'X-Forwarded-For: 198.51.100.12' http://127.0.0.1:18080/ 2>/dev/null || true)"
    if [ "$status" = "200" ]; then
        ready=1
        break
    fi
    if ! kill -0 "$nginx_pid" 2>/dev/null; then
        cat "$TEST_ROOT/nginx.log" >&2
        exit 1
    fi
    attempt="$((attempt + 1))"
    sleep 0.25
done
test "$ready" = "1"

clean_status="$(curl --silent --show-error --max-time 3 -o "$TEST_ROOT/clean.txt" -w '%{http_code}' \
    -H 'X-Forwarded-For: 198.51.100.11' http://127.0.0.1:18080/)"
test "$clean_status" = "200"
grep -Fx "allowed" "$TEST_ROOT/clean.txt"

banned_status="$(curl --silent --show-error --max-time 3 -o "$TEST_ROOT/banned.txt" -w '%{http_code}' \
    -H 'X-Forwarded-For: 198.51.100.10' http://127.0.0.1:18080/)"
test "$banned_status" = "403"

echo "CrowdSec OpenResty Bouncer live-mode integration passed: clean=200 banned=403"
