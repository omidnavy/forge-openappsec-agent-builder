#!/usr/bin/env python3
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

EXPECTED_KEY = "forge-test-key"
BANNED_IP = "198.51.100.10"

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path != "/v1/decisions":
            self.send_error(404)
            return
        if self.headers.get("x-api-key") != EXPECTED_KEY:
            self.send_error(401)
            return
        ip = parse_qs(parsed.query).get("ip", [""])[0]
        if ip == BANNED_IP:
            payload = [{
                "duration": "4h",
                "origin": "cscli",
                "scenario": "forge/mock-lapi",
                "scope": "ip",
                "type": "ban",
                "value": BANNED_IP
            }]
        else:
            payload = None
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18081), Handler).serve_forever()
