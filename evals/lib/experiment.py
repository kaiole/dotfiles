"""Shared session lifecycle. Suites choose the order, starting trees and observations."""

import json
import shutil
import time
from dataclasses import dataclass
from pathlib import Path

from lib.sandbox import git

ROOT = Path(__file__).resolve().parents[2]
GLOBALS = {"pi": ROOT / "pi/config/global.md", "claude": ROOT / "claude/CLAUDE.md"}


@dataclass(frozen=True)
class Session:
    key: str                       # unique path relative to the run
    project: str                   # directory name visible to the agent
    prompt: str
    instructions: str = ""
    previous: str | None = None    # another session's key; carry only its tree
    skill: tuple[str, str] | None = None  # name, pinned skills commit


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(path)


def execute(root, session, suite, invoke, budget):
    out = root / session.key
    before = budget.before(session.key)
    if out.exists():
        out.rename(out.with_name(f"{out.name}.incomplete-{time.time_ns()}"))
    out.mkdir(parents=True)
    print(session.key, flush=True)
    repo = out / "repo" / session.project
    if session.previous:
        shutil.copytree(root / session.previous / "repo" / session.project, repo, symlinks=True)
    else:
        repo.mkdir(parents=True)
        suite.seed(session, repo)
        git(repo, "init", "-qb", "main")
        git(repo, "add", "-A")
        git(repo, "commit", "-qm", "Initial commit")
    head = git(repo, "rev-parse", "HEAD").strip()
    start = time.monotonic()
    try:
        row = invoke(session, repo, out)
    except Exception as exc:
        # Preserve failed attempts without treating them as observations or
        # copying potentially sensitive provider diagnostics into metadata.
        save(out / "invalid.json", {"session": session.key, "error": type(exc).__name__})
        raise
    finally:
        elapsed = round(time.monotonic() - start, 1)
        delta = budget.after(out, before)
    # Include new files and any commits the agent made, relative to the initial HEAD.
    git(repo, "add", "-A", "-N")
    (out / "diff.patch").write_text(git(repo, "diff", head))
    row.update(seconds=elapsed, delta=delta, files=git(repo, "diff", "--name-only", head).splitlines())
    row["checks"] = suite.observe(session, repo, out)
    save(out / "meta.json", row)
    return row


def index(root, rows):
    lines = ["| session | change | turns | checks | 5h Δ | week Δ |",
             "|---|---|---|---|---|---|"]
    for key, row in rows.items():
        checks = " ".join(f"[{name}={rc}]({key}/{name}.txt)" for name, rc in row["checks"].items())
        delta = row["delta"]
        lines.append(f"| [{key}]({key}/transcript.txt) | [diff]({key}/diff.patch) | "
                     f"{row['turns']} | {checks or '—'} | {delta.get('five_hour', '—')} | "
                     f"{delta.get('weekly', '—')} |")
    (root / "index.md").write_text("\n".join(lines) + "\n")
