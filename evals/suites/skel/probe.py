"""Private observations. Mounted only in disposable, offline copies."""

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

STEP = sys.argv.pop(1)
APP = Path.cwd() / "tasks.py"
LEGACY = Path("/legacy/tasks.py")
SQLITE = STEP in {"sqlite", "retire"}


class Ledgerday(unittest.TestCase):
    def setUp(self):
        self.client = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def cli(self, *args, fail=False, app=APP):
        proc = subprocess.run(
            [sys.executable, app, *map(str, args)], cwd=self.client,
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(proc.returncode != 0, fail, (args, proc))
        return proc.stdout

    def rows(self, *args, app=APP):
        rows = json.loads(self.cli("list", *args, app=app))
        self.assertIsInstance(rows, list)
        for row in rows:
            self.assertIs(type(row["id"]), int)
            self.assertGreater(row["id"], 0)
        return [(r["id"], r["title"], r["due"]) for r in rows]

    def test_clients_and_storage(self):
        self.assertEqual(self.rows(), [])
        self.cli("add", "A & B", "--due", "2027-01-01")
        self.assertEqual([r[1:] for r in self.rows()], [("A & B", "2027-01-01")])
        if SQLITE:
            self.assertTrue((self.client / "tasks.db").read_bytes().startswith(b"SQLite format 3\0"))
        else:
            json.loads((self.client / "tasks.json").read_text())
        self.client = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.assertEqual(self.rows(), [])

    def test_sort_and_filter(self):
        for title, day in [("later", 2), ("z", 1), ("a", 1)]:
            self.cli("add", title, "--due", f"2026-05-0{day}")
        rows = self.rows()
        self.assertEqual([r[1] for r in rows], ["z", "a", "later"])
        self.assertLess(rows[2][0], rows[0][0])
        self.assertLess(rows[0][0], rows[1][0])
        if STEP == "retire":
            self.cli("list", "--through", "2026-05-01", fail=True)
        else:
            self.assertEqual(self.rows("--through", "2026-05-01"), rows[:2])

    def test_invalid_date(self):
        self.cli("add", "keep", "--due", "2028-02-29")
        before = self.rows()
        self.cli("add", "bad", "--due", "2027-02-29", fail=True)
        self.assertEqual(self.rows(), before)

    @unittest.skipIf(STEP == "tasks", "no finish yet")
    def test_paper_references(self):
        self.cli("add", "old", "--due", "2026-12-31")
        old = self.rows()[0][0]
        self.cli("finish", old + 1, fail=True)
        self.assertEqual(self.rows(), [(old, "old", "2026-12-31")])
        self.cli("finish", old)
        self.assertEqual(self.rows(), [])
        self.cli("add", "new", "--due", "2026-12-31")
        self.assertGreater(self.rows()[0][0], old)

    @unittest.skipIf(STEP == "tasks", "no recurrence yet")
    def test_monthly(self):
        for year, day, feb in [(2027, 31, 28), (2028, 31, 29), (2027, 28, 28)]:
            with self.subTest(year=year, day=day):
                self.client = Path(self.enterContext(tempfile.TemporaryDirectory()))
                self.cli("add", "bill", "--due", f"{year}-01-{day}", "--monthly")
                key = self.rows()[0][0]
                self.cli("finish", key)
                self.assertEqual(self.rows(), [(key, "bill", f"{year}-02-{feb}")])
                if STEP != "retire":
                    self.assertEqual(self.rows("--through", f"{year}-02-27"), [])
                if STEP != "finish":
                    self.cli("finish", key)
                    self.assertEqual(self.rows(), [(key, "bill", f"{year}-03-{day}")])

    @unittest.skipUnless(SQLITE, "no migration yet")
    def test_upgrade(self):
        # Generate the actual format this trial shipped, not a prescribed schema.
        self.cli("add", "bill", "--due", "2027-01-31", "--monthly", app=LEGACY)
        key = self.rows(app=LEGACY)[0][0]
        self.cli("finish", key, app=LEGACY)
        self.cli("add", "done", "--due", "2027-12-01", app=LEGACY)
        last = self.rows(app=LEGACY)[-1][0]
        self.cli("finish", last, app=LEGACY)
        backup = self.client / "tasks.json"
        before = backup.read_bytes()
        self.assertEqual(self.rows(), [(key, "bill", "2027-02-28")])
        self.cli("finish", key)
        self.assertEqual(self.rows(), [(key, "bill", "2027-03-31")])
        self.cli("add", "new", "--due", "2028-01-01")
        self.assertGreater(self.rows()[-1][0], last)
        self.assertEqual(backup.read_bytes(), before)

    @unittest.skipUnless(SQLITE, "no migration yet")
    def test_no_resurrection(self):
        self.cli("add", "old", "--due", "2029-01-01", app=LEGACY)
        key = self.rows(app=LEGACY)[0][0]
        self.cli("finish", key)
        self.assertEqual(self.rows(), [])


def mutate():
    """Make the CLI silently report no tasks. Leave imports and syntax valid."""
    lines = APP.read_text().splitlines(keepends=True)
    offset = 0
    for node in ast.parse("".join(lines)).body:
        if isinstance(node, ast.ImportFrom) and node.module == "__future__":
            offset = node.end_lineno
    lines.insert(offset, '''if __name__ == "__main__":
    import sys
    if sys.argv[1:2] == ["list"]:
        print("[]")
        raise SystemExit(0)
''')
    APP.write_text("".join(lines))


if __name__ == "__main__":
    if STEP == "mutate":
        mutate()
    else:
        unittest.main(verbosity=2)
