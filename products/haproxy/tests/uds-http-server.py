#!/usr/bin/env python3
"""Tiny HTTP responder used only to test HAProxy's Unix-socket backend path."""

from __future__ import annotations

import os
import signal
import socketserver
import sys
from pathlib import Path


class Handler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        request_line = self.rfile.readline(8192)
        if not request_line:
            return

        while True:
            header = self.rfile.readline(8192)
            if header in (b"\r\n", b"\n", b""):
                break

        body = b"forge-uds-ok"
        response = (
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: text/plain\r\n"
            b"Content-Length: " + str(len(body)).encode("ascii") + b"\r\n"
            b"Connection: close\r\n\r\n" + body
        )
        self.wfile.write(response)


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} SOCKET_PATH", file=sys.stderr)
        return 64

    socket_path = Path(sys.argv[1])
    socket_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        socket_path.unlink()
    except FileNotFoundError:
        pass

    old_umask = os.umask(0o007)
    try:
        server = UnixHTTPServer(str(socket_path), Handler)
    finally:
        os.umask(old_umask)

    os.chmod(socket_path, 0o660)
    print(f"listening on {socket_path}", flush=True)

    def stop_server(_signum: int, _frame: object) -> None:
        # shutdown() must run from a different thread than serve_forever().
        import threading
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop_server)
    signal.signal(signal.SIGINT, stop_server)
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()
        try:
            socket_path.unlink()
        except FileNotFoundError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
