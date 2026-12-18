#!/usr/bin/env python3
"""Passive Suricata smoke: replay a generated HTTP PCAP and assert EVE JSON."""

from __future__ import annotations

import argparse
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

SRC_IP = "192.0.2.10"
DST_IP = "198.51.100.20"
SRC_PORT = 45123
DST_PORT = 80
SID = 9000001


def checksum(data: bytes) -> int:
    if len(data) & 1:
        data += b"\x00"
    total = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    total = (total & 0xFFFF) + (total >> 16)
    total = (total & 0xFFFF) + (total >> 16)
    return (~total) & 0xFFFF


def tcp_frame(flags: int, seq: int, ack: int, payload: bytes = b"", reverse: bool = False) -> bytes:
    src_text, dst_text = (DST_IP, SRC_IP) if reverse else (SRC_IP, DST_IP)
    src_port, dst_port = (DST_PORT, SRC_PORT) if reverse else (SRC_PORT, DST_PORT)
    src, dst = socket.inet_aton(src_text), socket.inet_aton(dst_text)
    tcp_offset = 5 << 4
    tcp = struct.pack("!HHLLBBHHH", src_port, dst_port, seq, ack, tcp_offset,
                      flags, 65535, 0, 0) + payload
    pseudo = src + dst + struct.pack("!BBH", 0, socket.IPPROTO_TCP, len(tcp))
    tcp_sum = checksum(pseudo + tcp)
    tcp = struct.pack("!HHLLBBHHH", src_port, dst_port, seq, ack, tcp_offset,
                      flags, 65535, tcp_sum, 0) + payload
    total_length = 20 + len(tcp)
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, total_length, 1, 0x4000,
                     64, socket.IPPROTO_TCP, 0, src, dst)
    ip_sum = checksum(ip)
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, total_length, 1, 0x4000,
                     64, socket.IPPROTO_TCP, ip_sum, src, dst)
    return bytes.fromhex("00112233445566778899aabb0800") + ip + tcp


def write_pcap(path: Path) -> None:
    request = (
        b"GET /forge-passive-smoke HTTP/1.1\r\n"
        b"Host: observer.example\r\n"
        b"User-Agent: Forge-Surita-Smoke\r\n"
        b"Accept: */*\r\n\r\n"
    )
    response = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK"
    packets = [
        tcp_frame(0x02, 100, 0),
        tcp_frame(0x12, 200, 101, reverse=True),
        tcp_frame(0x10, 101, 201),
        tcp_frame(0x18, 101, 201, request),
        tcp_frame(0x18, 201, 101 + len(request), response, reverse=True),
    ]
    with path.open("wb") as stream:
        stream.write(struct.pack("<IHHIIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1))
        for index, packet in enumerate(packets, start=1):
            stream.write(struct.pack("<IIII", 1_800_000_000 + index, 0, len(packet), len(packet)))
            stream.write(packet)


def parse_events(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def write_inputs(root: Path) -> tuple[Path, Path, Path, Path]:
    input_dir, output_dir, data_dir = root / "input", root / "output", root / "data"
    input_dir.mkdir()
    output_dir.mkdir()
    (data_dir / "rules").mkdir(parents=True)
    (data_dir / "rules" / "suricata.rules").write_text("", encoding="utf-8")
    pcap, rules = input_dir / "input.pcap", input_dir / "local.rules"
    write_pcap(pcap)
    rules.write_text(
        'alert http any any -> any any (msg:"Forge Surita passive HTTP smoke"; '
        'flow:established,to_server; http.uri; content:"/forge-passive-smoke"; '
        f'sid:{SID}; rev:1;)\n',
        encoding="utf-8",
    )
    return input_dir, output_dir, pcap, rules


def verify_events(path: Path) -> None:
    events = parse_events(path)
    alerts = [
        event for event in events
        if event.get("event_type") == "alert"
        and event.get("alert", {}).get("signature_id") == SID
    ]
    if not alerts:
        raise RuntimeError(
            f"Expected EVE alert SID {SID} was not generated in {path}; "
            f"observed event types: {[event.get('event_type') for event in events]}"
        )
    alert = alerts[0]
    if alert.get("src_ip") != SRC_IP or alert.get("dest_ip") != DST_IP:
        raise RuntimeError(f"Unexpected EVE source/destination addresses: {alert!r}")
    if not any(event.get("event_type") == "http" for event in events):
        raise RuntimeError("Suricata did not emit an HTTP EVE transaction event.")
    print(f"PASS: EVE alert SID {SID}, HTTP EVE event, {SRC_IP} -> {DST_IP}; {len(events)} EVE events.")


def run_local(binary: str, config: str, root: Path) -> None:
    input_dir, output_dir, _, _ = write_inputs(root)
    command = [
        binary, "-c", config, "-r", str(input_dir / "input.pcap"),
        "-S", str(input_dir / "local.rules"), "-l", str(output_dir),
        "--set", "outputs.1.eve-log.enabled=yes",
    ]
    result = subprocess.run(command, env=os.environ.copy(), text=True, capture_output=True, timeout=120)
    if result.returncode:
        raise RuntimeError(f"Local PCAP replay failed.\nstdout:\n{result.stdout[-3000:]}\nstderr:\n{result.stderr[-5000:]}")
    verify_events(output_dir / "eve.json")


def make_host_tree_removable(image: str, data_dir: Path) -> None:
    """Restore host cleanup access to files created by the non-root test container."""
    command = [
        "docker", "run", "--rm", "--network", "none", "--read-only",
        "--user", "0:0",
        "--mount", f"type=bind,src={data_dir},dst=/cleanup",
        "--entrypoint", "/usr/bin/chmod", image, "-R", "a+rwX", "/cleanup",
    ]
    result = subprocess.run(command, text=True, capture_output=True, timeout=30)
    if result.returncode:
        raise RuntimeError(
            "Could not restore host cleanup permissions for the temporary data mount.\\n"
            f"stdout:\\n{result.stdout[-2000:]}\\nstderr:\\n{result.stderr[-3000:]}"
        )


def run_container(image: str, root: Path) -> None:
    input_dir, output_dir, _, _ = write_inputs(root)
    for directory in (input_dir, output_dir, root / "data"):
        directory.chmod(0o777)
    command = [
        "docker", "run", "--rm", "--network", "none", "--read-only",
        "--user", "65532:65532", "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532",
        "--mount", f"type=bind,src={input_dir},dst=/run/forge-smoke,readonly",
        "--mount", f"type=bind,src={output_dir},dst=/var/log/suricata",
        "--mount", f"type=bind,src={root / 'data'},dst=/var/lib/suricata",
        image, "-c", "/etc/suricata/suricata.yaml",
        "-r", "/run/forge-smoke/input.pcap",
        "-S", "/run/forge-smoke/local.rules",
        "-l", "/var/log/suricata",
        "--set", "outputs.1.eve-log.enabled=yes",
    ]
    result = None
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=180)
    finally:
        make_host_tree_removable(image, root / "data")
    if result.returncode:
        raise RuntimeError(f"Hardened container replay failed.\\nstdout:\\n{result.stdout[-3000:]}\\nstderr:\\n{result.stderr[-5000:]}")
    verify_events(output_dir / "eve.json")

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suricata")
    parser.add_argument("--config")
    parser.add_argument("--docker-image")
    args = parser.parse_args()
    if args.docker_image:
        with tempfile.TemporaryDirectory(prefix="forge-surita-container-") as tmp:
            run_container(args.docker_image, Path(tmp))
        return 0
    if not args.suricata or not args.config:
        parser.error("provide --docker-image or both --suricata and --config")
    with tempfile.TemporaryDirectory(prefix="forge-surita-local-") as tmp:
        run_local(args.suricata, args.config, Path(tmp))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
