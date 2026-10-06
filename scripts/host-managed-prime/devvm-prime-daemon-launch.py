#!/usr/libexec/platform-python
"""Startup/reload Prime launcher for EL8 Python 3.6 and systemd 239.

Default mode must run as UID 400 in devvm-prime-daemon.service.
--check is read-only and can run outside that service as UID 400.
--ensure is a UID 400 client preflight; it starts/reloads through systemd only.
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

UID = 400
HOME = "/home/ndsadmin"
EXECUTABLE = "/mnt/devvm/custom/prime/bin/prime-agent"
SOCKET_PATH = "/tmp/prime-agent-400/daemon.sock"
EXPECTED_CGROUP = "/devvm.slice/devvm-prime.slice/devvm-prime-daemon.service"
START_TIMEOUT = 60.0
PROBE_TIMEOUT = 1.0
POLL_INTERVAL = 0.2
MAX_HELLO_BYTES = 65536
Peer = namedtuple("Peer", "pid ready")


class LaunchError(Exception):
    pass


def unified_cgroup(pid):
    with open("/proc/{}/cgroup".format(pid), "r") as stream:
        for line in stream:
            if line.startswith("0::"):
                return line[3:].rstrip("\n")
    raise LaunchError("Unified cgroup v2 is required.")


def require_uid():
    if os.getuid() != UID or os.geteuid() != UID:
        raise LaunchError("Run as ndsadmin (UID 400), not as root.")


def require_boot_context():
    require_uid()
    if unified_cgroup("self") != EXPECTED_CGROUP:
        raise LaunchError("Refusing launch outside devvm-prime-daemon.service.")
    if os.environ.get("HOME") != HOME:
        raise LaunchError("HOME must be /home/ndsadmin.")
    if not os.path.isfile(EXECUTABLE) or not os.access(EXECUTABLE, os.X_OK):
        raise LaunchError("The stable Prime executable is not available.")


def probe(timeout=PROBE_TIMEOUT):
    """Return None for no listener, or Peer(pid, ready) for a managed peer.

    Check SO_PEERCRED and cgroup before reading the greeting. The greeting
    contains internal owner data. Never print, store, or include it in errors.
    """
    deadline = time.monotonic() + timeout
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        try:
            sock.connect(SOCKET_PATH)
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ECONNREFUSED):
                return None
            raise LaunchError("Cannot safely connect to the Prime socket.")
        credentials = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                      struct.calcsize("3i"))
        pid, uid, _gid = struct.unpack("3i", credentials)
        if uid != UID or pid <= 0:
            raise LaunchError("The Prime socket has an unexpected owner.")
        try:
            peer_cgroup = unified_cgroup(pid)
        except FileNotFoundError:
            return Peer(pid, False)
        if peer_cgroup != EXPECTED_CGROUP:
            raise LaunchError("An existing Prime daemon is outside the managed "
                              "service. Leave it running; drain it separately.")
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
        # Recheck after the greeting. Do not rely only on a pathname or PID.
        try:
            if unified_cgroup(pid) != EXPECTED_CGROUP:
                raise LaunchError("The Prime peer left the managed service.")
        except FileNotFoundError:
            return Peer(pid, False)
        return Peer(pid, True)
    finally:
        sock.close()


def launch():
    require_boot_context()
    deadline = time.monotonic() + START_TIMEOUT
    child = None
    while time.monotonic() < deadline:
        peer = probe(min(PROBE_TIMEOUT, max(0.01, deadline - time.monotonic())))
        if peer is not None and peer.ready:
            print("Prime supervisor ready in managed cgroup (PID {}).".format(peer.pid))
            return
        if peer is None and child is None:
            # Detached process group, NOT a new cgroup. All native replacements,
            # workers and ordinary fork/exec descendants inherit this service.
            # Native Prime startup owns socket lease/stale-socket handling.
            child = subprocess.Popen(
                [EXECUTABLE, "--cwd", HOME, "--mode", "daemon",
                 "--daemon-socket", SOCKET_PATH],
                cwd=HOME, stdin=subprocess.DEVNULL,
                stdout=None, stderr=None, close_fds=True,
                start_new_session=True)
        # A native replacement may win readiness even if the initial child exits.
        # Spawn at most once; never race repeated launches against that recovery.
        if child is not None:
            child.poll()
        time.sleep(min(POLL_INTERVAL, max(0.0, deadline - time.monotonic())))
    raise LaunchError("Timed out waiting for a ready Prime daemon in this service.")


def ensure():
    """Client preflight: reuse a safe peer, or ask systemd to create one."""
    require_uid()
    peer = probe()
    if peer is not None and peer.ready:
        return
    state = subprocess.run(
        ["/usr/bin/systemctl", "--system", "show", "--property=ActiveState",
         "--value", "devvm-prime-daemon.service"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, timeout=10)
    if state.returncode:
        raise LaunchError("Cannot inspect managed service: " + state.stderr.strip())
    state = state.stdout.strip()
    if state in ("active", "reloading"):
        # Native shutdown leaves this oneshot service active(exited). Reload
        # runs our safe launcher, unlike restart which would kill workers.
        action = "reload"
    elif state in ("inactive", "failed", "activating"):
        action = "start"
    else:
        raise LaunchError("Managed service is {}; retry after it settles.".format(state))
    print("Starting resource-controlled Prime daemon...", file=sys.stderr)
    result = subprocess.run(
        ["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "--system", "--no-ask-password", action,
         "devvm-prime-daemon.service"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, timeout=85)
    if result.returncode:
        raise LaunchError("Managed service {} failed: {}. Inspect: systemctl status "
                          "devvm-prime-daemon.service".format(
                              action, result.stderr.strip() or result.stdout.strip()))
    peer = probe()
    if peer is None or not peer.ready:
        raise LaunchError("Managed daemon was not ready after service " + action)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", action="store_true",
                       help="Read-only managed-peer readiness check; never launch.")
    modes.add_argument("--ensure", action="store_true",
                       help="Client preflight; safely start/reload the system service if needed.")
    args = parser.parse_args(argv)
    try:
        if args.check:
            require_uid()
            peer = probe()
            if peer is None or not peer.ready:
                raise LaunchError("No ready managed Prime daemon is available.")
            print("Managed Prime supervisor is ready (PID {}).".format(peer.pid))
        elif args.ensure:
            ensure()
        else:
            launch()
    except (LaunchError, OSError, subprocess.TimeoutExpired) as error:
        # No greeting, credentials, environment, or internal descriptors are logged.
        print("devvm-prime-daemon: {}".format(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
