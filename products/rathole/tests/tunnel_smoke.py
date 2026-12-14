#!/usr/bin/env python3
"""Exercise a real mutually authenticated Rathole tunnel over TCP and UDP."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from typing import Optional


class EchoTCPHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        while True:
            data = self.request.recv(65536)
            if not data:
                return
            self.request.sendall(data)


class EchoUDPHandler(socketserver.DatagramRequestHandler):
    def handle(self) -> None:
        data = self.rfile.read()
        self.wfile.write(data)


class ThreadedTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


class ThreadedUDPServer(socketserver.ThreadingUDPServer):
    allow_reuse_address = True
    daemon_threads = True


def free_port(sock_type: int, used: set[int]) -> int:
    for _ in range(32):
        with socket.socket(socket.AF_INET, sock_type) as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port not in used:
            used.add(port)
            return port
    raise RuntimeError("Unable to allocate a unique local test port")


def command_output(command: list[str], *, timeout: int = 20) -> str:
    completed = subprocess.run(
        command,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
    )
    return completed.stdout


def generate_keypair(binary: Optional[str], image: Optional[str]) -> tuple[str, str]:
    if image:
        output = command_output(
            [
                "docker", "run", "--rm", "--network", "host", "--read-only",
                "--cap-drop=ALL", "--security-opt=no-new-privileges",
                "--pids-limit=32", "--memory=64m", image, "--genkey",
            ]
        )
    else:
        if not binary:
            raise ValueError("binary is required when image is not set")
        output = command_output([binary, "--genkey"])

    lines = [line.strip() for line in output.splitlines()]
    values: dict[str, str] = {}
    for marker in ("Private Key:", "Public Key:"):
        try:
            index = lines.index(marker)
            values[marker] = lines[index + 1]
        except (ValueError, IndexError) as exc:
            raise RuntimeError("Unexpected --genkey output shape (key material redacted)") from exc
    if not values["Private Key:"] or not values["Public Key:"]:
        raise RuntimeError("Rathole --genkey returned an empty key")
    return values["Private Key:"], values["Public Key:"]


def write_configs(
    work: pathlib.Path,
    *,
    binary: Optional[str],
    image: Optional[str],
) -> tuple[pathlib.Path, pathlib.Path, dict[str, int]]:
    server_private, server_public = generate_keypair(binary, image)
    client_private, client_public = generate_keypair(binary, image)

    tcp_ports: set[int] = set()
    udp_ports: set[int] = set()
    ports = {
        "control": free_port(socket.SOCK_STREAM, tcp_ports),
        "server_tcp": free_port(socket.SOCK_STREAM, tcp_ports),
        "origin_tcp": free_port(socket.SOCK_STREAM, tcp_ports),
        "server_udp": free_port(socket.SOCK_DGRAM, udp_ports),
        "origin_udp": free_port(socket.SOCK_DGRAM, udp_ports),
    }

    tcp_token = "rathole-build-smoke-tcp-token-2026"
    udp_token = "rathole-build-smoke-udp-token-2026"
    pattern = "Noise_KK_25519_ChaChaPoly_BLAKE2s"

    control_port = ports["control"]
    server_tcp_port = ports["server_tcp"]
    server_udp_port = ports["server_udp"]
    origin_tcp_port = ports["origin_tcp"]
    origin_udp_port = ports["origin_udp"]

    server = f"""[server]
bind_addr = "127.0.0.1:{control_port}"

[server.transport]
type = "noise"

[server.transport.noise]
pattern = "{pattern}"
local_private_key = "{server_private}"
remote_public_key = "{client_public}"

[server.services.tcp_echo]
type = "tcp"
token = "{tcp_token}"
bind_addr = "127.0.0.1:{server_tcp_port}"

[server.services.udp_echo]
type = "udp"
token = "{udp_token}"
bind_addr = "127.0.0.1:{server_udp_port}"
"""

    client = f"""[client]
remote_addr = "127.0.0.1:{control_port}"
retry_interval = 1

[client.transport]
type = "noise"

[client.transport.noise]
pattern = "{pattern}"
local_private_key = "{client_private}"
remote_public_key = "{server_public}"

[client.services.tcp_echo]
type = "tcp"
token = "{tcp_token}"
local_addr = "127.0.0.1:{origin_tcp_port}"

[client.services.udp_echo]
type = "udp"
token = "{udp_token}"
local_addr = "127.0.0.1:{origin_udp_port}"
"""

    server_path = work / "server.toml"
    client_path = work / "client.toml"
    server_path.write_text(server, encoding="utf-8")
    client_path.write_text(client, encoding="utf-8")
    # These are disposable test credentials; allow the non-root runtime UID
    # to read the bind-mounted files in the hardened container test.
    server_path.chmod(0o444)
    client_path.chmod(0o444)
    work.chmod(0o755)
    return server_path, client_path, ports


def start_origins(ports: dict[str, int]):
    tcp_server = ThreadedTCPServer(
        ("127.0.0.1", ports["origin_tcp"]), EchoTCPHandler
    )
    udp_server = ThreadedUDPServer(
        ("127.0.0.1", ports["origin_udp"]), EchoUDPHandler
    )
    threads = [
        threading.Thread(target=tcp_server.serve_forever, daemon=True),
        threading.Thread(target=udp_server.serve_forever, daemon=True),
    ]
    for thread in threads:
        thread.start()
    return tcp_server, udp_server


def start_local(
    binary: str,
    server_config: pathlib.Path,
    client_config: pathlib.Path,
    work: pathlib.Path,
):
    server_log = (work / "server.log").open("wb")
    client_log = (work / "client.log").open("wb")
    server = subprocess.Popen(
        [binary, "--server", str(server_config)],
        stdout=server_log,
        stderr=subprocess.STDOUT,
        cwd=work,
    )
    client = subprocess.Popen(
        [binary, "--client", str(client_config)],
        stdout=client_log,
        stderr=subprocess.STDOUT,
        cwd=work,
    )
    return [server, client], [server_log, client_log], []


def start_containers(
    image: str,
    server_config: pathlib.Path,
    client_config: pathlib.Path,
    work: pathlib.Path,
    container_names: list[str],
) -> None:
    run_id = work.name.replace("rathole-smoke-", "", 1)
    names = [f"rathole-smoke-server-{run_id}", f"rathole-smoke-client-{run_id}"]
    configs = [server_config, client_config]
    modes = ["--server", "--client"]
    paths = ["/etc/rathole/server.toml", "/etc/rathole/client.toml"]
    for name, config, mode, destination in zip(names, configs, modes, paths):
        # Remove only this test's exact PID-derived name after an interrupted attempt.
        subprocess.run(
            ["docker", "rm", "-f", name],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        # Register before launch so cleanup also covers partial docker-run failures.
        container_names.append(name)
        command_output(
            [
                "docker", "run", "-d", "--name", name,
                "--network", "host",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--pids-limit=64",
                "--memory=128m",
                "--ulimit=nofile=65536:65536",
                "--mount",
                f"type=bind,src={config},dst={destination},readonly",
                image, mode, destination,
            ]
        )


def check_running(local_processes, container_names: list[str]) -> None:
    for process in local_processes:
        if process.poll() is not None:
            raise RuntimeError(f"Rathole process exited early with status {process.returncode}")
    for name in container_names:
        state = command_output(
            ["docker", "inspect", "--format", "{{.State.Running}}", name]
        ).strip()
        if state != "true":
            raise RuntimeError(f"Rathole container {name} is not running")


def tcp_roundtrip(port: int) -> bool:
    payload = b"rathole-tcp-forwarding-passed"
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1.0) as sock:
            sock.settimeout(1.0)
            sock.sendall(payload)
            received = bytearray()
            while len(received) < len(payload):
                chunk = sock.recv(len(payload) - len(received))
                if not chunk:
                    return False
                received.extend(chunk)
            return bytes(received) == payload
    except OSError:
        return False


def udp_roundtrip(port: int) -> bool:
    payload = b"rathole-udp-forwarding-passed"
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(1.0)
            sock.sendto(payload, ("127.0.0.1", port))
            received, _ = sock.recvfrom(2048)
            return received == payload
    except OSError:
        return False


def assert_hardening(image: str, container_names: list[str]) -> None:
    for name in container_names:
        inspect = json.loads(command_output(["docker", "inspect", name]))[0]
        if inspect["Config"].get("User") != "65532:65532":
            raise RuntimeError(f"{name}: expected runtime user 65532:65532")
        host = inspect["HostConfig"]
        if not host.get("ReadonlyRootfs"):
            raise RuntimeError(f"{name}: root filesystem is not read-only")
        if "ALL" not in (host.get("CapDrop") or []):
            raise RuntimeError(f"{name}: Linux capabilities were not all dropped")
        security_options = host.get("SecurityOpt") or []
        if not any("no-new-privileges" in item for item in security_options):
            raise RuntimeError(f"{name}: no-new-privileges is not enabled")
        if host.get("Privileged"):
            raise RuntimeError(f"{name}: privileged mode must remain disabled")


def save_runner_diagnostic(name: str, content: str) -> None:
    runner_temp = os.environ.get("RUNNER_TEMP")
    if not runner_temp:
        return
    destination = pathlib.Path(runner_temp) / f"rathole-{name}.log"
    try:
        destination.write_text(content, encoding="utf-8")
    except OSError as exc:
        print(f"Unable to save {destination}: {exc}", file=sys.stderr)


def print_diagnostics(
    work: pathlib.Path,
    container_names: list[str],
    local_processes,
) -> None:
    for name in container_names:
        try:
            output = subprocess.run(
                ["docker", "logs", name],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=5,
            ).stdout
            print(f"--- {name} logs ---\n{output}", file=sys.stderr)
            save_runner_diagnostic(name, output)
        except Exception as exc:
            print(f"Unable to read {name} logs: {exc}", file=sys.stderr)
    for name in ("server.log", "client.log"):
        path = work / name
        if path.exists():
            content = path.read_text(errors="replace")
            print(f"--- {name} ---\n{content}", file=sys.stderr)
            save_runner_diagnostic(name, content)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", help="Path to a locally built Rathole executable")
    parser.add_argument("--docker-image", help="Image to test as non-root server/client containers")
    args = parser.parse_args()
    if bool(args.binary) == bool(args.docker_image):
        parser.error("provide exactly one of --binary or --docker-image")

    local_processes = []
    log_handles = []
    container_names: list[str] = []
    work = pathlib.Path(tempfile.mkdtemp(prefix="rathole-smoke-"))
    tcp_origin = udp_origin = None
    status = 1
    try:
        server_config, client_config, ports = write_configs(
            work, binary=args.binary, image=args.docker_image
        )
        tcp_origin, udp_origin = start_origins(ports)

        if args.docker_image:
            start_containers(
                args.docker_image, server_config, client_config, work, container_names
            )
        else:
            local_processes, log_handles, container_names = start_local(
                args.binary, server_config, client_config, work
            )

        deadline = time.monotonic() + 35
        tcp_ok = udp_ok = False
        while time.monotonic() < deadline:
            check_running(local_processes, container_names)
            if not tcp_ok:
                tcp_ok = tcp_roundtrip(ports["server_tcp"])
            if tcp_ok and not udp_ok:
                udp_ok = udp_roundtrip(ports["server_udp"])
            if tcp_ok and udp_ok:
                break
            time.sleep(0.25)

        if not tcp_ok:
            raise RuntimeError("TCP tunnel did not return the origin echo payload")
        if not udp_ok:
            raise RuntimeError("UDP tunnel did not return the origin echo datagram")

        if args.docker_image:
            assert_hardening(args.docker_image, container_names)

        print("Rathole tunnel smoke passed.")
        print("Transport: mutually authenticated Noise_KK_25519_ChaChaPoly_BLAKE2s.")
        print("TCP service forwarding: passed.")
        print("UDP service forwarding: passed.")
        if args.docker_image:
            print("Runtime user: 65532:65532.")
            print("Read-only root filesystem: true.")
            print("Linux capabilities: all dropped.")
            print("No-new-privileges: enabled.")
        status = 0
    except Exception as exc:
        print(f"Rathole tunnel smoke failed: {exc}", file=sys.stderr)
        print_diagnostics(work, container_names, local_processes)
        status = 1
    finally:
        for name in reversed(container_names):
            subprocess.run(
                ["docker", "stop", "--time", "3", name],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
            subprocess.run(
                ["docker", "rm", "-f", name],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
        for process in local_processes:
            if process.poll() is None:
                process.send_signal(signal.SIGINT)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        for handle in log_handles:
            handle.close()
        if tcp_origin:
            tcp_origin.shutdown()
            tcp_origin.server_close()
        if udp_origin:
            udp_origin.shutdown()
            udp_origin.server_close()
        # This work directory holds disposable test-only keys and tokens.
        for path in work.iterdir():
            try:
                path.chmod(0o600)
            except OSError:
                pass
        for path in work.iterdir():
            try:
                path.unlink()
            except OSError:
                pass
        work.chmod(0o700)
        work.rmdir()
    return status


if __name__ == "__main__":
    raise SystemExit(main())
