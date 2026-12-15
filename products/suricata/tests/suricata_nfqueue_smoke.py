#!/usr/bin/env python3
"""Exercise Suricata's NFQUEUE verdict path using disposable loopback traffic."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


TABLE = f"forge_surita_nfq_{os.getpid()}"
CONTAINER = f"forge-surita-nfqueue-smoke-{os.getpid()}"
SID = 9000002


def run(
    command: list[str],
    *,
    timeout: int = 30,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(command, text=True, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(
            f"Command failed ({result.returncode}): {' '.join(command)}\n"
            f"stdout:\n{result.stdout[-3000:]}\nstderr:\n{result.stderr[-5000:]}"
        )
    return result


def make_server() -> tuple[ThreadingHTTPServer, list[int]]:
    requests: list[int] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(1)
            body = b"surita-nfqueue-ok\n"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, requests


def read_block_event(log_file: Path, timeout: float = 8.0) -> dict[str, object] | None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if log_file.exists():
            try:
                lines = log_file.read_text(encoding="utf-8").splitlines()
            except OSError:
                lines = []
            for line in lines:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                alert = event.get("alert", {})
                if event.get("event_type") == "alert" and alert.get("signature_id") == SID:
                    return event
        time.sleep(0.1)
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--docker-image", required=True)
    args = parser.parse_args()

    docker = shutil.which("docker")
    if not docker:
        raise RuntimeError("docker CLI is required")
    if not shutil.which("sudo") or not shutil.which("nft"):
        raise RuntimeError("sudo and nftables are required")

    allowed_server, allowed_requests = make_server()
    blocked_server, blocked_requests = make_server()
    allowed_port = allowed_server.server_address[1]
    blocked_port = blocked_server.server_address[1]
    if allowed_port == blocked_port:
        raise RuntimeError("Test servers unexpectedly selected the same port")

    temp_root = Path(tempfile.mkdtemp(prefix="forge-surita-nfq-"))
    rules_dir = temp_root / "rules"
    logs_dir = temp_root / "logs"
    data_dir = temp_root / "data"
    for directory in (rules_dir, logs_dir, data_dir):
        directory.mkdir(mode=0o777)
    # Bind mounts retain host ownership; root in the container has no DAC_OVERRIDE.
    # Make only these disposable test directories writable by the test process.
    logs_dir.chmod(0o777)
    data_dir.chmod(0o777)
    (rules_dir / "nfqueue.rules").write_text(
        f'drop tcp any any -> any {blocked_port} '
        f'(msg:"Forge Surita NFQUEUE live drop smoke"; sid:{SID}; rev:1;)\n',
        encoding="utf-8",
    )
    eve_file = logs_dir / "eve.json"
    nft_created = False
    container_started = False

    try:
        # The nftables rules only queue two ephemeral loopback TCP ports.
        nft_script = (
            f"table inet {TABLE} {{\n"
            "  chain input {\n"
            "    type filter hook input priority -150; policy accept;\n"
            f'    iifname "lo" tcp dport {allowed_port} queue num 0\n'
            f'    iifname "lo" tcp dport {blocked_port} queue num 0\n'
            "  }\n"
            "}\n"
        )
        nft_result = subprocess.run(
            ["sudo", "nft", "-f", "-"],
            input=nft_script,
            text=True,
            capture_output=True,
            timeout=30,
        )
        if nft_result.returncode:
            raise RuntimeError(
                "Could not install disposable NFQUEUE rule; the runner may not expose "
                "nftables/NFQUEUE kernel support.\n"
                f"stdout:\n{nft_result.stdout}\nstderr:\n{nft_result.stderr}"
            )
        nft_created = True

        docker_args = [
            docker, "run", "--detach",
            "--name", CONTAINER,
            "--network", "host",
            "--user", "0:0",
            "--read-only",
            "--cap-drop=ALL",
            "--cap-add=NET_ADMIN",
            "--security-opt=no-new-privileges",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m",
            "--tmpfs", "/run:rw,nosuid,nodev,size=16m",
            "--mount", f"type=bind,src={rules_dir},dst=/nfq,readonly",
            "--mount", f"type=bind,src={logs_dir},dst=/var/log/suricata",
            "--mount", f"type=bind,src={data_dir},dst=/var/lib/suricata",
            args.docker_image,
            "-c", "/etc/suricata/suricata.yaml",
            "-q", "0",
            "-S", "/nfq/nfqueue.rules",
            "-l", "/var/log/suricata",
            "--set", "outputs.1.eve-log.enabled=yes",
        ]
        container_started = True
        run(docker_args, timeout=30)

        running = False
        for _ in range(50):
            state = run(
                [docker, "inspect", "--format", "{{.State.Running}}", CONTAINER],
                check=False,
            )
            if state.returncode == 0 and state.stdout.strip() == "true":
                running = True
                time.sleep(1.0)
                break
            time.sleep(0.1)
        if not running:
            logs = run([docker, "logs", CONTAINER], check=False)
            raise RuntimeError(
                "Suricata NFQUEUE container did not stay running.\n"
                f"{logs.stdout[-5000:]}\n{logs.stderr[-3000:]}"
            )

        with urllib.request.urlopen(f"http://127.0.0.1:{allowed_port}/allowed", timeout=4) as response:
            body = response.read()
            if response.status != 200 or b"surita-nfqueue-ok" not in body:
                raise RuntimeError("The allowed NFQUEUE flow did not reach its local server")

        blocked = False
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{blocked_port}/blocked", timeout=2) as response:
                response.read()
        except (urllib.error.URLError, TimeoutError, OSError):
            blocked = True
        if not blocked:
            raise RuntimeError("The selected NFQUEUE test flow was not blocked")

        event = read_block_event(eve_file)
        if event is None:
            logs = run([docker, "logs", CONTAINER], check=False)
            raise RuntimeError(
                f"Suricata did not emit NFQUEUE drop alert SID {SID}.\n"
                f"Container logs:\n{logs.stdout[-5000:]}\n{logs.stderr[-3000:]}"
            )
        action = event.get("alert", {}).get("action")
        if action != "blocked":
            raise RuntimeError(f"Expected EVE alert action='blocked', got {action!r}")
        if len(allowed_requests) != 1:
            raise RuntimeError(f"Expected one allowed HTTP request, got {len(allowed_requests)}")
        if blocked_requests:
            raise RuntimeError("The blocked HTTP request unexpectedly reached its test server")

        print(
            f"PASS: NFQUEUE allowed loopback flow to {allowed_port}, dropped flow to "
            f"{blocked_port}, and emitted EVE SID {SID} with action=blocked."
        )
        return 0
    finally:
        if container_started:
            run([docker, "rm", "-f", CONTAINER], check=False)
        if nft_created:
            run(["sudo", "nft", "delete", "table", "inet", TABLE], check=False)
        allowed_server.shutdown()
        blocked_server.shutdown()
        allowed_server.server_close()
        blocked_server.server_close()
        shutil.rmtree(temp_root, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
