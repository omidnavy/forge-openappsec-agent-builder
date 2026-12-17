#!/usr/bin/env python3
"""Probe the HAProxy master CLI socket from the host-side CI runner."""

from __future__ import annotations

import socket
import sys


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} SOCKET_PATH", file=sys.stderr)
        return 64

    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(5)
    try:
        client.connect(sys.argv[1])
        client.sendall(b"@1 show info\n")
        client.shutdown(socket.SHUT_WR)

        chunks: list[bytes] = []
        while True:
            chunk = client.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
        response = b"".join(chunks).decode("utf-8", errors="replace")
    except OSError as exc:
        print(f"master CLI probe failed: {exc}", file=sys.stderr)
        return 1
    finally:
        client.close()

    if "Name:" not in response or "Version:" not in response:
        print(f"unexpected master CLI response: {response[:1000]}", file=sys.stderr)
        return 1

    print("HAProxy master CLI returned show info successfully.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
