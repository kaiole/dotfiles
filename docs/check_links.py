"""Check local inline links and the routes into root and component feature maps."""

import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
MAP = ROOT / "docs/features/README.md"
FENCE = re.compile(r"^```.*?^```", re.MULTILINE | re.DOTALL)
CODE = re.compile(r"`[^`\n]*`")
LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
HEADING = re.compile(r"^#+[ \t]+(.+)$", re.MULTILINE)
# Source comments use repo-relative paths, including the component prefix.
POINTER = re.compile(
    r"(?<![\w/.-])((?:[\w.-]+/)*docs/[\w/.-]+\.md(?:#[\w-]+)?)"
)


def blank(match):
    return re.sub(r"[^\n]", " ", match.group())


def anchors(text):
    found = set()
    for title in HEADING.findall(text):
        base = re.sub(r"[^\w\- ]", "", title.strip().lower()).replace(" ", "-")
        slug = base
        n = 0
        while slug in found:
            n += 1
            slug = f"{base}-{n}"
        found.add(slug)
    return found


def reachable(start, links):
    seen = {start}
    pending = [start]
    while pending:
        for target in links.get(pending.pop(), ()):
            if target not in seen:
                seen.add(target)
                pending.append(target)
    return seen


def navigation(pages, links):
    def index_for(component):
        index = component / "docs/features/README.md"
        if component != ROOT and index not in pages:
            return component / "README.md"
        return index

    guide = ROOT / "AGENTS.md"
    if guide not in pages:
        yield "missing AGENTS.md"
    for path in pages:
        if path.name == "AGENTS.md":
            index = index_for(path.parent)
            if index not in links[path]:
                yield f"{path.relative_to(ROOT)}: missing link to {index.relative_to(ROOT)}"

    # Only README indexes introduce features. A task shortcut from elsewhere
    # must not mask a missing entry in the component's own map.
    indexes = {p: links[p] for p in pages if p.name == "README.md"}
    indexed = reachable(MAP, indexes)
    discovered = reachable(MAP, links)
    for page in pages:
        name = page.relative_to(ROOT)
        feature_dir = next(
            (d for d in name.parents if d.match("docs/features")), None
        )
        if feature_dir:
            index = index_for(ROOT / feature_dir.parent.parent)
            local = {
                p: targets
                for p, targets in indexes.items()
                if p == index or ROOT / feature_dir in p.parents
            }
            if index not in indexed or page not in reachable(index, local):
                yield f"{name}: not in the feature map {index.relative_to(ROOT)}"
        elif page != guide and page not in discovered:
            yield f"{name}: unreachable from the feature map"


def main():
    listed = subprocess.check_output(
        ["git", "ls-files", "-z", "--stage", "--others", "--exclude-standard"],
        cwd=ROOT,
    ).decode()
    # Git lists submodules as a single path. Check their published entry
    # points, not installed dependencies or the example repos inside skills.
    missing = set()
    files = set()
    for entry in filter(None, listed.split("\0")):
        # Only tracked entries have a mode/object/stage prefix.
        info, _, name = entry.rpartition("\t")
        path = ROOT / name
        if info.startswith("160000 "):
            if not (path / ".git").exists():
                print(f"SKIP {name}: submodule not initialized")
                missing.add(path)
            else:
                files.update(path.glob("README.md"))
                files.update(path.glob("*/SKILL.md"))
        elif path.is_file() and not path.is_symlink():
            trial = {"fixture", "candidates"}.intersection(Path(name).parts)
            if name.startswith("evals/") and trial:
                continue
            files.add(path)

    pages = {}
    sources = {}
    for path in sorted(files):
        if path.suffix == ".md":
            pages[path] = FENCE.sub(blank, path.read_text())
        elif ROOT / "evals" not in path.parents:
            # Trial runners refer to other repos' docs. Ignore binary assets.
            data = path.read_bytes()
            if b"\0" not in data[:8192] and b"docs/" in data:
                sources[path] = data.decode(errors="ignore")

    headings = {path: anchors(text) for path, text in pages.items()}
    links = {path: set() for path in pages}
    problems = []
    for path, text in {**pages, **sources}.items():
        if path in pages:
            matches = LINK.finditer(CODE.sub(blank, text))
            base = path.parent
        else:
            matches = POINTER.finditer(text)
            base = ROOT
        for match in matches:
            target = match.group(1)
            if re.match(r"[a-zA-Z][\w+.-]*:", target):
                continue
            name, _, anchor = unquote(target).partition("#")
            file = (base / name).resolve() if name else path
            if any(file == sub or sub in file.parents for sub in missing):
                continue
            where = f"{path.relative_to(ROOT)}:{text.count(chr(10), 0, match.start()) + 1}"
            if ROOT not in file.parents or not file.exists():
                problems.append(f"{where}: no file {target}")
            elif anchor and anchor not in headings.get(file, ()):
                problems.append(f"{where}: no heading {target}")
            elif path in pages and file in pages:
                links[path].add(file)

    problems.extend(navigation(pages, links))
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"Docs: links and feature routes OK ({len(pages)} pages)")
    return int(bool(problems))


if __name__ == "__main__":
    sys.exit(main())
