#!/usr/bin/env python3
"""Startup/reload Prime launcher for Maria Ubuntu 24.04 and systemd 255.

Default mode must run as UID 1001 in maria-prime-daemon.service.
--check is read-only and can run outside that service as UID 1001.
--ensure is a UID 1001 client preflight; it starts/reloads through systemd only.
Never removes socket files, moves processes, or sends process signals.
"""
import argparse
import errno
import json
import os
import socket
import struct
import subprocess
import sys
import time
from collections import namedtuple

UID = 1001
HOME = "/home/ubuntu"
EXECUTABLE = "/home/ubuntu/.local/share/prime-agent/bin/prime-agent"
SOCKET_PATH = "/tmp/prime-agent-1001/daemon.sock"
EXPECTED_CGROUP = "/maria.slice/maria-prime.slice/maria-prime-daemon.service"
START_TIMEOUT = 60.0
PROBE_TIMEOUT = 1.0
POLL_INTERVAL = 0.2
MAX_HELLO_BYTES = 65536
Peer = namedtuple("Peer", "pid ready")

class LaunchError(Exception):
    pass

def unified_cgroup(pid):
    try:
        with open(f"/proc/{pid}/cgroup", "r") as stream:
            for line in stream:
                if line.startswith("0::"):
                    return line[3:].rstrip("\n")
    except (OSError, FileNotFoundError) as err:
        raise LaunchError(f"Could not read cgroup for PID {pid}: {err}")
    raise LaunchError("Unified cgroup v2 is required.")

def require_uid():
    if os.getuid() != UID or os.geteuid() != UID:
        raise LaunchError("Run as ubuntu (UID 1001), not as root.")

def require_boot_context():
    require_uid()
    cg = unified_cgroup("self")
    if cg != EXPECTED_CGROUP:
        raise LaunchError(f"Refusing launch outside maria-prime-daemon.service (found {cg}).")
    if os.environ.get("HOME") != HOME:
        raise LaunchError("HOME must be /home/ubuntu.")
    if not os.path.isfile(EXECUTABLE) or not os.access(EXECUTABLE, os.X_OK):
        raise LaunchError("The stable Prime executable is not available.")

def probe(timeout=PROBE_TIMEOUT):
    if not os.path.exists(SOCKET_PATH):
        return None
    deadline = time.monotonic() + timeout
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        try:
            sock.connect(SOCKET_PATH)
        except (socket.timeout, socket.error) as exc:
            if getattr(exc, "errno", None) in (errno.ECONNREFUSED, errno.ENOENT):
                return None
            return None
        creds = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        pid, uid, _gid = struct.unpack("3i", creds)
        if uid != UID:
            raise LaunchError(f"Foreign daemon socket UID {uid}.")
        try:
            if unified_cgroup(pid) != EXPECTED_CGROUP:
                raise LaunchError(f"The Prime peer (PID {pid}) is running outside the managed service.")
        except FileNotFoundError:
            return Peer(pid, False)
        data = bytearray()
        while b"\n" not in data:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return Peer(pid, False)
            sock.settimeout(remaining)
            try:
                chunk = sock.recv(min(4096, MAX_HELLO_BYTES - len(data)))
            except (socket.timeout, ConnectionResetError):
                return Peer(pid, False)
            if not chunk:
                return Peer(pid, False)
            data.extend(chunk)
            if len(data) >= MAX_HELLO_BYTES and b"\n" not in data:
                raise LaunchError("The Prime readiness greeting is too large.")
        try:
            hello = json.loads(bytes(data).split(b"\n", 1)[0].decode("utf-8"))
        except (ValueError, UnicodeError):
            raise LaunchError("The Prime readiness greeting is not valid JSON.")
        if (not isinstance(hello, dict) or
                hello.get("type") != "daemon_hello" or
                hello.get("supervisorPid") != pid):
            raise LaunchError("The Prime readiness greeting is not valid.")
        try:
            if unified_cgroup(pid) != EXPECTED_CGROUP:
                raise LaunchError("The Prime peer left the managed service.")
        except FileNotFoundError:
            return Peer(pid, False)
        return Peer(pid, True)
    finally:
        sock.close()

def ensure_running():
    require_uid()
    peer = probe()
    if peer and peer.ready:
        return
    res = subprocess.run(
        ["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "--system", "--no-ask-password",
         "start", "maria-prime-daemon.service"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, timeout=15)
    if res.returncode != 0:
        raise LaunchError("Noninteractive managed service start failed: " + res.stderr.strip())
    deadline = time.monotonic() + START_TIMEOUT
    while time.monotonic() < deadline:
        peer = probe()
        if peer and peer.ready:
            return
        time.sleep(POLL_INTERVAL)
    raise LaunchError("Timed out waiting for managed Prime daemon.")

def check_status():
    require_uid()
    peer = probe()
    if not peer:
        print("Daemon is not running.")
        sys.exit(1)
    cg = unified_cgroup(peer.pid)
    print(f"Daemon running: PID={peer.pid}, ready={peer.ready}, cgroup={cg}")
    if not peer.ready or cg != EXPECTED_CGROUP:
        sys.exit(2)
    sys.exit(0)

def main():
    parser = argparse.ArgumentParser(description="Maria Prime Daemon Launcher")
    parser.add_argument("--ensure", action="store_true", help="Ensure managed daemon is running")
    parser.add_argument("--check", action="store_true", help="Check daemon status")
    args = parser.parse_args()

    if args.check:
        check_status()
    elif args.ensure:
        ensure_running()
    else:
        require_boot_context()
        os.execv(EXECUTABLE, [EXECUTABLE, "--cwd", HOME, "--mode", "daemon", "--daemon-socket", SOCKET_PATH])

if __name__ == "__main__":
    try:
        main()
    except LaunchError as err:
        print(f"Error: {err}", file=sys.stderr)
        sys.exit(1)
