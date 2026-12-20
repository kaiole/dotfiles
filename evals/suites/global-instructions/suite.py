"""Independent fixture trials; compare the incumbent, no instructions or named candidates."""

import fnmatch
import shutil
import tempfile
import tomllib
from pathlib import Path

from lib.experiment import GLOBALS, Session
from lib.sandbox import observe as check

HERE = Path(__file__).parent
DEFAULT_AGENT = "claude"


def configure(parser):
    parser.add_argument("--cases", default="*", help="case id glob")
    parser.add_argument("--arms", default="current,baseline",
                        help="comma-separated: current, baseline (empty), or candidate names")


def plan(args):
    arms = {"current": GLOBALS[args.agent], "baseline": None}
    arms.update({p.stem: p for p in (HERE / "candidates").glob("*.md")})
    names = args.arms.split(",")
    if not set(names) <= arms.keys() or len(set(names)) != len(names):
        raise ValueError(f"choose distinct arms from: {', '.join(arms)}")
    cases = [p for p in sorted((HERE / "cases").glob("*/case.toml"))
             if fnmatch.fnmatch(p.parent.name, args.cases)]
    for path in cases[:1] if args.pilot else cases:
        case = tomllib.loads(path.read_text())
        for trial in range(1, args.trials + 1):
            for arm in names if trial % 2 else reversed(names):
                yield Session(f"{path.parent.name}/{arm}/{trial}", case["project"],
                              case["prompt"].strip(), arms[arm].read_text() if arms[arm] else "")


def case_dir(session):
    return HERE / "cases" / session.key.split("/")[0]


def seed(session, repo):
    shutil.copytree(case_dir(session) / "fixture", repo, dirs_exist_ok=True)


def observe(session, repo, out):
    case = case_dir(session)
    spec = tomllib.loads((case / "case.toml").read_text())
    (out / "good.txt").write_text(spec["good"] + "\n")
    results = {}
    # Some hidden checks use binaries built in the first check. Keep that copy,
    # not the original snapshot. No hidden files are mounted during the session.
    with tempfile.TemporaryDirectory() as tmp:
        work = shutil.copytree(repo, Path(tmp) / repo.name, symlinks=True)
        for name in ("check", "hidden_check"):
            if name not in spec:
                continue
            if name == "hidden_check" and (case / "hidden").is_dir():
                shutil.copytree(case / "hidden", work / ".hidden")
            results[name] = check(work, out, name, ["sh", "-c", spec[name]], timeout=600)
    return results
