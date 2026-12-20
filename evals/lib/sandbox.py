"""The agent and all operations on its repo run inside bubblewrap."""

import subprocess
from pathlib import Path


def sandbox(repo, cmd, *, mounts=(), online=False, timeout=60, check=True, env=None):
    clean = {"PATH": "/usr/bin:/bin", "HOME": "/home/dev", "LANG": "C.UTF-8", "TZ": "UTC",
             "PYTHONDONTWRITEBYTECODE": "1", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_AUTHOR_NAME": "dev", "GIT_AUTHOR_EMAIL": "dev@localhost",
             "GIT_COMMITTER_NAME": "dev", "GIT_COMMITTER_EMAIL": "dev@localhost"}
    dest = f"/work/{repo.name}"
    args = ["bwrap", "--die-with-parent", "--new-session", "--unshare-all",
            "--ro-bind", "/usr", "/usr", "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--dir", clean["HOME"], "--bind", repo, dest,
            "--chdir", dest]
    for name in ("bin", "sbin", "lib", "lib64"):
        args += ["--ro-bind", f"/{name}", f"/{name}"]
    if online:
        args += ["--share-net"]
        for name in ("hosts", "resolv.conf", "nsswitch.conf", "ssl", "ca-certificates"):
            path = Path("/etc") / name
            args += ["--ro-bind", path.resolve(), path]
    result = subprocess.run([*args, *mounts, "--", *cmd], env=clean | (env or {}),
                            stdin=subprocess.DEVNULL, capture_output=True, text=True,
                            errors="replace", timeout=timeout, check=False)
    if (check and result.returncode) or result.stderr.startswith("bwrap:"):
        raise RuntimeError(f"{cmd[0]} failed: {result.stderr[-2000:]}")
    return result


def git(repo, *args):
    return sandbox(repo, ["git", *args]).stdout


def observe(repo, out, name, cmd, *, mounts=(), timeout=60):
    try:
        result = sandbox(repo, cmd, check=False, mounts=mounts, timeout=timeout)
        log, status = result.stdout + result.stderr, result.returncode
    except subprocess.TimeoutExpired:
        log, status = f"Timed out after {timeout} seconds", "timeout"
    (out / f"{name}.txt").write_text(log)
    return status
