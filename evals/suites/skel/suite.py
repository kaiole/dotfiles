"""One comparison is a pair of project histories, never a pair of turns."""

import shutil
import tempfile
import tomllib
from pathlib import Path

from lib.experiment import GLOBALS, Session
from lib.sandbox import git
from lib.sandbox import observe as check

HERE = Path(__file__).parent
DEFAULT_AGENT = "pi"
FROZEN = "adf7543a1ea65327cfb6d5b27170541a99a183a6"
SCENARIO = tomllib.loads((HERE / "scenario.toml").read_text())


def configure(parser):
    pass


def legacy_usage(root, previous, config):
    # The original Pi runner already measured these windows, before shared manifests.
    if ("pi" in previous and previous.get("skel") == FROZEN and config["agent"] == "pi"
            and config["model"] == "openai-codex/" + previous["model"]
            and config["effort"] == previous["thinking"]):
        for meta in root.glob("*/*/*/meta.json"):
            yield meta.with_name("quota.json")


def plan(args):
    instructions = GLOBALS[args.agent].read_text()
    for trial in range(1, args.trials + 1):
        for arm in ("baseline", "skel") if trial % 2 else ("skel", "baseline"):
            previous = None
            prefix = f"{arm}/{trial}"
            if arm == "skel":
                previous = f"{prefix}/init"
                yield Session(previous, "ledgerday", "Ledgerday", instructions, skill=("skel", FROZEN))
            for step, prompt in SCENARIO["requests"].items():
                key = f"{prefix}/{step}"
                yield Session(key, "ledgerday", prompt, instructions, previous)
                previous = key


def seed(session, repo):
    (repo / "README.md").write_text(SCENARIO["brief"])


def observe(session, repo, out):
    step = out.name
    git(repo, "add", "-A")
    git(repo, "commit", "--allow-empty", "-qm", step)
    checks = {}
    mounts = ["--ro-bind", HERE / "probe.py", "/probe.py"]
    if step in ("sqlite", "retire"):
        mounts += ["--ro-bind", out.parent / "month_end/repo/ledgerday", "/legacy"]
    if step == "init":
        checks["scaffold"] = check(repo, out, "scaffold", ["sh", "-ec", """
            for f do test -f "$f" || { echo "missing $f"; exit 1; }; done
            test -x check
            if grep -nF -e 'TODO(skel)' -e '{{name}}' "$@"; then exit 1; else test $? = 1; fi
        """, "init", "AGENTS.md", "check", "docs/check_links.py",
            "docs/spec/README.md", "docs/design/README.md"])
    for name in ("gate", "behavior", "mutant"):
        if step == "init" and name != "gate":
            continue
        if name == "mutant" and checks["gate"] != 0:
            continue
        with tempfile.TemporaryDirectory() as tmp:
            work = shutil.copytree(repo, Path(tmp) / repo.name, symlinks=True)
            probe = ["python3", "-I", "/probe.py"]
            if name == "behavior":
                checks[name] = check(work, out, name, [*probe, step], mounts=mounts)
                continue
            if name == "mutant" and check(work, out, name, [*probe, "mutate"], mounts=mounts) != 0:
                checks[name] = "unavailable"
                continue
            rc = check(work, out, name, ["sh", "-c", "test -e check || exit 125; exec ./check"])
            checks[name] = "missing" if rc == 125 else rc
    return checks
