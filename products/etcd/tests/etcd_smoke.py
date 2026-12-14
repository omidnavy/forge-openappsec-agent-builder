#!/usr/bin/env python3
"""Exercise etcd v3.7 using mutual TLS, its HTTPS gRPC gateway, and durable storage."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request


def run(command: list[str], *, timeout: int = 20, check: bool = True, env: dict[str, str] | None = None) -> str:
    completed = subprocess.run(
        command,
        check=check,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
        env=env,
    )
    return completed.stdout


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def openssl(work: pathlib.Path, *args: str) -> None:
    run(["openssl", *args], timeout=20)


def create_tls(work: pathlib.Path) -> None:
    openssl(work, "genrsa", "-out", str(work / "ca.key"), "2048")
    openssl(
        work, "req", "-x509", "-new", "-key", str(work / "ca.key"),
        "-sha256", "-days", "2", "-subj", "/CN=Forge-etcd-test-CA",
        "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign",
        "-addext", "subjectKeyIdentifier=hash",
        "-out", str(work / "ca.crt"),
    )
    server_ext = work / "server.ext"
    server_ext.write_text(
        "basicConstraints=CA:FALSE\n"
        "keyUsage=digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth,clientAuth\n"
        "subjectAltName=DNS:localhost,IP:127.0.0.1\n",
        encoding="utf-8",
    )
    client_ext = work / "client.ext"
    client_ext.write_text(
        "basicConstraints=CA:FALSE\n"
        "keyUsage=digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=clientAuth\n",
        encoding="utf-8",
    )
    for name, extensions in (("server", server_ext), ("client", client_ext)):
        openssl(work, "genrsa", "-out", str(work / f"{name}.key"), "2048")
        openssl(
            work, "req", "-new", "-key", str(work / f"{name}.key"),
            "-subj", f"/CN=forge-etcd-{name}", "-out", str(work / f"{name}.csr"),
        )
        openssl(
            work, "x509", "-req", "-in", str(work / f"{name}.csr"),
            "-CA", str(work / "ca.crt"), "-CAkey", str(work / "ca.key"),
            "-CAcreateserial", "-out", str(work / f"{name}.crt"),
            "-days", "2", "-sha256", "-extfile", str(extensions),
        )
    for path in work.iterdir():
        if path.suffix in (".key", ".crt", ".csr", ".srl"):
            path.chmod(0o444)
    server_cert = run([
        "openssl", "verify", "-CAfile", str(work / "ca.crt"),
        str(work / "server.crt"),
    ])
    if "OK" not in server_cert:
        raise RuntimeError("The generated server certificate did not validate.")


def write_config(work: pathlib.Path, client_port: int, peer_port: int, state: str, tls_dir: str, data_dir: str) -> pathlib.Path:
    config = work / "etcd.yaml"
    if config.exists():
        config.chmod(0o644)
    config.write_text(
        "\n".join([
            "name: forge-etcd-smoke",
            f"data-dir: {data_dir}",
            f"listen-peer-urls: https://127.0.0.1:{peer_port}",
            f"initial-advertise-peer-urls: https://127.0.0.1:{peer_port}",
            f"listen-client-urls: https://127.0.0.1:{client_port}",
            f"advertise-client-urls: https://127.0.0.1:{client_port}",
            f"initial-cluster: forge-etcd-smoke=https://127.0.0.1:{peer_port}",
            f"initial-cluster-state: {state}",
            "initial-cluster-token: forge-etcd-smoke-only",
            "enable-grpc-gateway: true",
            "client-transport-security:",
            f"  cert-file: {tls_dir}/server.crt",
            f"  key-file: {tls_dir}/server.key",
            "  client-cert-auth: true",
            f"  trusted-ca-file: {tls_dir}/ca.crt",
            "peer-transport-security:",
            f"  cert-file: {tls_dir}/server.crt",
            f"  key-file: {tls_dir}/server.key",
            "  client-cert-auth: true",
            f"  trusted-ca-file: {tls_dir}/ca.crt",
            "",
        ]),
        encoding="utf-8",
    )
    config.chmod(0o444)
    work.chmod(0o755)
    return config


class EtcdHarness:
    def __init__(self, *, binary_dir: pathlib.Path | None, image: str | None,
                 work: pathlib.Path, data: pathlib.Path, client_port: int,
                 peer_port: int):
        self.binary_dir = binary_dir
        self.image = image
        self.work = work
        self.data = data
        self.client_port = client_port
        self.peer_port = peer_port
        self.container_name = "forge-etcd-smoke-" + work.name.rsplit("-", 1)[-1]
        self.process: subprocess.Popen | None = None

    @property
    def endpoint(self) -> str:
        return f"https://127.0.0.1:{self.client_port}"

    def tool(self, name: str, *args: str, timeout: int = 15) -> str:
        if self.image:
            command = [
                "docker", "exec", "-e", "ETCDCTL_API=3", self.container_name,
                f"/usr/local/bin/{name}", *args,
            ]
        else:
            assert self.binary_dir is not None
            command = [str(self.binary_dir / name), *args]
        environment = os.environ.copy()
        environment["ETCDCTL_API"] = "3"
        return run(command, timeout=timeout, env=environment)

    def etcdctl(self, *args: str, timeout: int = 15) -> str:
        return self.tool(
            "etcdctl",
            f"--endpoints={self.endpoint}",
            f"--cacert={'/run/etcd-smoke' if self.image else self.work}/ca.crt",
            f"--cert={'/run/etcd-smoke' if self.image else self.work}/client.crt",
            f"--key={'/run/etcd-smoke' if self.image else self.work}/client.key",
            *args,
            timeout=timeout,
        )

    def start(self, state: str) -> None:
        tls_dir = "/run/etcd-smoke" if self.image else str(self.work)
        data_dir = "/var/lib/etcd" if self.image else str(self.data)
        config = write_config(self.work, self.client_port, self.peer_port, state, tls_dir, data_dir)
        if self.image:
            command = [
                "docker", "run", "--detach",
                "--name", self.container_name,
                "--network", "host",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--pids-limit=256",
                "--memory=512m",
                "--ulimit=nofile=65536:65536",
                "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
                "--mount", f"type=bind,src={self.work},dst=/run/etcd-smoke,readonly",
                "--mount", f"type=bind,src={self.data},dst=/var/lib/etcd",
                self.image,
                "--config-file=/run/etcd-smoke/etcd.yaml",
            ]
            run(["docker", "rm", "-f", self.container_name], check=False)
            run(command, timeout=30)
        else:
            assert self.binary_dir is not None
            log = (self.work / "etcd.log").open("ab")
            self.process = subprocess.Popen(
                [
                    str(self.binary_dir / "etcd"),
                    f"--config-file={config}",
                ],
                stdout=log,
                stderr=subprocess.STDOUT,
                cwd=self.work,
            )
            # Keep the handle alive until the process has stopped.
            self._log_handle = log

    def stop(self) -> None:
        if self.image:
            run(["docker", "stop", "--time", "10", self.container_name],
                timeout=15, check=False)
            run(["docker", "rm", "-f", self.container_name],
                timeout=15, check=False)
        elif self.process is not None:
            if self.process.poll() is None:
                self.process.send_signal(signal.SIGTERM)
                try:
                    self.process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=5)
            self.process = None
            handle = getattr(self, "_log_handle", None)
            if handle:
                handle.close()
                self._log_handle = None

    def check_running(self) -> None:
        if self.image:
            state = run([
                "docker", "inspect", "--format", "{{.State.Running}}",
                self.container_name,
            ]).strip()
            if state != "true":
                raise RuntimeError("The etcd runtime container exited.")
        elif self.process is not None and self.process.poll() is not None:
            raise RuntimeError(
                f"etcd exited early with status {self.process.returncode}."
            )

    def wait_healthy(self) -> None:
        deadline = time.monotonic() + 40
        last_error = "not ready"
        while time.monotonic() < deadline:
            self.check_running()
            try:
                self.etcdctl("endpoint", "health", timeout=4)
                return
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                last_error = str(exc)
                time.sleep(0.35)
        raise TimeoutError(f"etcd did not become healthy: {last_error}")

    def check_hardening(self) -> None:
        if not self.image:
            return
        inspect = json.loads(run(["docker", "inspect", self.container_name]))[0]
        if inspect["Config"].get("User") != "65532:65532":
            raise RuntimeError("Runtime user is not 65532:65532.")
        host = inspect["HostConfig"]
        if not host.get("ReadonlyRootfs"):
            raise RuntimeError("Runtime root filesystem is not read-only.")
        if "ALL" not in (host.get("CapDrop") or []):
            raise RuntimeError("Runtime did not drop all Linux capabilities.")
        options = host.get("SecurityOpt") or []
        if not any("no-new-privileges" in item for item in options):
            raise RuntimeError("Runtime no-new-privileges is not enabled.")
        if host.get("Privileged"):
            raise RuntimeError("Runtime must not be privileged.")


def gateway_roundtrip(harness: EtcdHarness, work: pathlib.Path) -> None:
    context = ssl.create_default_context(cafile=str(work / "ca.crt"))
    context.load_cert_chain(
        certfile=str(work / "client.crt"),
        keyfile=str(work / "client.key"),
    )

    def post(path: str, payload: dict) -> dict:
        request = urllib.request.Request(
            harness.endpoint + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, context=context, timeout=10) as response:
            if response.status != 200:
                raise RuntimeError(f"gRPC gateway returned HTTP {response.status}.")
            return json.loads(response.read())

    key = "Zm9yZ2UvZ3JwYy1nYXRld2F5"  # base64("forge/grpc-gateway")
    value = "bXV0dWFsLXRscy1wYXNzZWQ="  # base64("mutual-tls-passed")
    post("/v3/kv/put", {"key": key, "value": value})
    result = post("/v3/kv/range", {"key": key})
    entries = result.get("kvs", [])
    if not entries:
        raise RuntimeError("The gRPC gateway KV range returned no key.")
    if entries[0].get("key") != key or entries[0].get("value") != value:
        raise RuntimeError("The gRPC gateway returned an unexpected KV value.")


def ensure_container_data_owner(path: pathlib.Path) -> None:
    if os.geteuid() == 0:
        os.chown(path, 65532, 65532)
        return
    sudo = shutil.which("sudo")
    if not sudo:
        raise RuntimeError("The container test needs permission to chown its disposable data directory.")
    run([sudo, "-n", "chown", "65532:65532", str(path)], timeout=10)


def save_diagnostics(work: pathlib.Path, container_name: str | None) -> None:
    output = ""
    if container_name:
        completed = subprocess.run(
            ["docker", "logs", container_name],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=5,
        )
        output += completed.stdout
    log = work / "etcd.log"
    if log.exists():
        output += log.read_text(encoding="utf-8", errors="replace")
    if output:
        print("--- etcd diagnostics ---\n" + output[-12000:], file=sys.stderr)
        runner_temp = os.environ.get("RUNNER_TEMP")
        if runner_temp:
            destination = pathlib.Path(runner_temp) / "forge-etcd-diagnostics.log"
            destination.write_text(output[-50000:], encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary-dir", type=pathlib.Path)
    parser.add_argument("--docker-image")
    args = parser.parse_args()
    if bool(args.binary_dir) == bool(args.docker_image):
        parser.error("provide exactly one of --binary-dir or --docker-image")
    if args.binary_dir:
        args.binary_dir = args.binary_dir.resolve()
        if not (args.binary_dir / "etcd").is_file():
            parser.error("--binary-dir must contain etcd, etcdctl, and etcdutl")

    work = pathlib.Path(tempfile.mkdtemp(prefix="etcd-smoke-"))
    data = work / "data"
    data.mkdir(mode=0o700)
    client_port = free_port()
    peer_port = free_port()
    while peer_port == client_port:
        peer_port = free_port()
    container_name = None
    harness = None
    try:
        create_tls(work)
        if args.docker_image:
            ensure_container_data_owner(data)
        harness = EtcdHarness(
            binary_dir=args.binary_dir,
            image=args.docker_image,
            work=work,
            data=data,
            client_port=client_port,
            peer_port=peer_port,
        )
        container_name = harness.container_name if args.docker_image else None

        harness.start("new")
        harness.wait_healthy()
        harness.check_hardening()

        harness.etcdctl("put", "forge/smoke/persistence", "survives-restart")
        stored = harness.etcdctl("get", "forge/smoke/persistence")
        if "survives-restart" not in stored:
            raise RuntimeError("etcdctl did not return the stored value.")

        gateway_roundtrip(harness, work)

        snapshot_path = "/var/lib/etcd/forge-smoke.snapshot.db" if args.docker_image else str(data / "forge-smoke.snapshot.db")
        harness.etcdctl("snapshot", "save", snapshot_path, timeout=30)
        snapshot = harness.tool(
            "etcdutl", "snapshot", "status", snapshot_path, "--write-out=json",
            timeout=20,
        )
        snapshot_status = json.loads(snapshot)
        if not snapshot_status:
            raise RuntimeError("etcdutl returned empty snapshot metadata.")

        harness.stop()
        harness.start("existing")
        harness.wait_healthy()
        persisted = harness.etcdctl("get", "forge/smoke/persistence")
        if "survives-restart" not in persisted:
            raise RuntimeError("The KV value did not survive an etcd restart.")

        print("etcd v3.7.4 runtime smoke passed.")
        print("Mutual-TLS client endpoint and certificate authentication: passed.")
        print("etcdctl endpoint health and KV put/get: passed.")
        print("HTTPS gRPC-gateway v3 KV put/range: passed.")
        print("etcd snapshot save and etcdutl snapshot status: passed.")
        print("Persistent KV data across graceful restart: passed.")
        if args.docker_image:
            harness.check_hardening()
            print("Runtime user: 65532:65532.")
            print("Read-only root filesystem: true.")
            print("Linux capabilities: all dropped.")
            print("No-new-privileges: enabled.")
        return 0
    except Exception as exc:
        print(f"etcd smoke test failed: {exc}", file=sys.stderr)
        if harness is not None:
            try:
                save_diagnostics(work, container_name)
            except Exception as diagnostic_error:
                print(f"Unable to collect etcd diagnostics: {diagnostic_error}", file=sys.stderr)
        return 1
    finally:
        if harness is not None:
            try:
                harness.stop()
            except Exception as exc:
                print(f"etcd cleanup warning: {exc}", file=sys.stderr)
        # The hardened container owns its bind-mounted data directory. Return
        # ownership to this job before removing the disposable test tree.
        if args.docker_image and data.exists():
            if os.geteuid() == 0:
                os.chown(data, os.getuid(), os.getgid())
            else:
                sudo = shutil.which("sudo")
                if sudo:
                    subprocess.run(
                        [sudo, "-n", "chown", "-R",
                         f"{os.getuid()}:{os.getgid()}", str(data)],
                        check=False, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL, timeout=10,
                    )
        data.chmod(0o700)
        # Test-only keys, certificates, and snapshot are removed on every exit path.
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
