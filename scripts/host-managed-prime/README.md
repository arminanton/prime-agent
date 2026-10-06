# Managed Prime host launchers

These are the reviewed host deployment sources for the existing Maria and DevVM launchers. They are not compiled into Prime's binary and do not modify model, auth, session or extension settings.

The client preflight reuses a ready peer after checking UID, service cgroup and the native greeting. When startup is needed, the first mutation uses the absolute sudo/systemctl paths, `sudo -n`, `--system` and `--no-ask-password` for the fixed host Prime unit. It must never invoke plain interactive systemctl and then fall back after a Polkit prompt. Permission failure is terminal; no privilege grant is created.

Maria uses its existing simple service. DevVM retains its existing oneshot/RemainAfterExit service and safe reload path, which starts a missing supervisor without restarting busy workers. Do not interchange these lifecycle mechanisms or automatically restart a non-ready service while workers may still be active.

Installed paths:
- Maria: `/usr/local/libexec/maria-prime-daemon-launch.py`; wrapper `/home/ubuntu/.local/share/prime-agent/bin/unique`; fixed unit `maria-prime-daemon.service`.
- DevVM: `/usr/local/libexec/devvm-prime-daemon-launch.py`; wrapper `/mnt/devvm/custom/prime/bin/unique`; fixed unit `devvm-prime-daemon.service`.

Both hosts already provide noninteractive sudo permission. A different host needs separately reviewed exact-unit permission; these scripts do not request a password or broaden sudoers.

Regression command: `python3 scripts/host-managed-prime/test_launchers.py`. The suite intercepts actual launcher subprocess calls, verifies first-attempt noninteractive exact-unit startup, ready-peer reuse and terminal permission failure without an interactive fallback. It also runs with DevVM's Python3.6.
