"""Shared on-disk conventions for dev-sync, mem and idea."""

import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

HOME = Path.home().resolve()
VAULT = HOME / "mem"
GIT = VAULT / ".git"
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
BOUNDARY = ".note.md"
TRASH = ".trash.md"
LIFETIME = timedelta(days=30)


def configured():
    # Don't inherit an unrelated repository or index (e.g. from a Git hook).
    for key in (
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ):
        os.environ.pop(key, None)
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    return not VAULT.is_symlink() and not GIT.is_symlink() and GIT.is_dir()


def pending_operation():
    return any(
        (GIT / name).exists()
        for name in (
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-apply",
            "rebase-merge",
            "sequencer",
            "BISECT_START",
        )
    )


def notes(kind):
    """Find entry points, not supporting files. Never follow a mirror symlink."""
    root = VAULT / kind
    if root.is_symlink():
        return
    for directory, children, files in os.walk(root):
        folder = Path(directory)
        if "README.md" not in files and BOUNDARY not in files:
            children[:] = [
                s for s in children if s != ".git" and s.isprintable()
            ]
            continue
        children.clear()
        readme = folder / "README.md"
        if (
            folder.parent != root
            and folder != root
            and SLUG.fullmatch(folder.name)
            and not readme.is_symlink()
            and readme.is_file()
        ):
            yield folder


def expired_trash():
    cutoff = datetime.now(timezone.utc) - LIFETIME
    for kind in ("dev", "ideas"):
        for folder in notes(kind):
            marker = folder / TRASH
            if marker.is_symlink() or not marker.is_file():
                continue
            try:
                stamp = datetime.fromisoformat(marker.read_text().strip())
            except ValueError:
                continue
            if stamp.tzinfo and stamp < cutoff:
                yield str(folder.relative_to(VAULT))
