"""Exercise two machines with real Git, isolated homes and a local bare remote."""

import fcntl
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

COMMAND = Path(__file__).resolve().with_name("dev-sync")


class SyncTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = self.root / "private.git"
        self.a = self.root / "linux/dev-mem"
        self.b = self.root / "mac/dev-mem"
        self.env = {
            "PATH": os.environ["PATH"],
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "a@example.org",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "a@example.org",
            "GIT_ALLOW_PROTOCOL": "file",
        }
        self.git(self.root, "init", "-b", "main", str(self.a))
        (self.a / "task.md").write_text("first\nsecond\nthird\n")
        (self.a / ".gitignore").write_text(".obsidian/\n")
        self.git(self.a, "add", ".")
        self.git(self.a, "commit", "-m", "initial")
        self.git(self.root, "clone", "--bare", str(self.a), str(self.remote))
        self.git(self.a, "remote", "add", "origin", str(self.remote))
        self.git(self.root, "clone", str(self.remote), str(self.b))

    def git(self, cwd, *args):
        return subprocess.check_output(
            ["git", *args],
            cwd=cwd,
            env=self.env,
            stderr=subprocess.PIPE,
            text=True,
        ).strip()

    def sync(self, repo, *args, code=0):
        result = subprocess.run(
            [COMMAND, *args],
            check=False,
            cwd=self.root,
            text=True,
            capture_output=True,
            timeout=15,
            env={**self.env, "HOME": str(repo.parent)},
        )
        self.assertEqual(result.returncode, code, result.stderr)
        return result.stderr

    def test_handoff_and_freshness(self):
        self.sync(self.b, "--refresh")
        note = self.a / "new.md"
        note.write_text("next")
        (self.a / ".obsidian").mkdir()
        (self.a / ".obsidian/local.md").touch()
        self.sync(self.a)
        self.sync(self.b, "--refresh")
        self.assertFalse((self.b / note.name).exists())
        os.utime(self.b / ".git/dev-sync.fresh", (0, 0))
        (self.b / "other.md").touch()
        self.sync(self.b, "--refresh")
        self.assertEqual((self.b / note.name).read_text(), "next")
        self.assertFalse((self.b / ".obsidian").exists())
        self.assertNotIn("other.md", self.git(self.remote, "ls-tree", "HEAD"))
        self.sync(self.b)
        self.sync(self.a)
        self.assertTrue((self.a / "other.md").exists())
        self.assertEqual(
            self.git(self.a, "rev-parse", "HEAD"),
            self.git(self.b, "rev-parse", "HEAD"),
        )

    def test_deletion_and_unrelated_change(self):
        (self.a / "task.md").unlink()
        (self.b / "another task.md").touch()
        self.sync(self.a)
        self.sync(self.b)
        self.sync(self.a)
        for repo in (self.a, self.b):
            self.assertFalse((repo / "task.md").exists())
            self.assertTrue((repo / "another task.md").exists())
            self.assertFalse(self.git(repo, "status", "--porcelain"))

    def test_no_content_merges(self):
        left = "edited\nsecond\nthird\n"
        right = "first\nsecond\nmodified\n"
        (self.a / "task.md").write_text(left)
        (self.b / "task.md").write_text(right)
        self.sync(self.a)
        for args in [(), ("--refresh",)]:
            self.assertIn("task.md", self.sync(self.b, *args, code=3))
            self.assertEqual((self.b / "task.md").read_text(), right)
            self.assertFalse(self.git(self.b, "status", "--porcelain"))
            self.assertFalse((self.b / ".git/MERGE_HEAD").exists())
            self.assertEqual(
                self.git(self.remote, "show", "HEAD:task.md"), left.strip()
            )
        self.git(self.b, "merge", "--no-edit", "origin/main")
        self.sync(self.b)
        self.sync(self.a)
        self.assertIn("modified", (self.a / "task.md").read_text())

    def test_add_add_and_delete_modify_are_conflicts(self):
        for repo, content in [(self.a, "one"), (self.b, "two")]:
            (repo / "new.md").write_text(content)
        (self.a / "task.md").unlink()
        (self.b / "task.md").write_text("keep")
        self.sync(self.a)
        error = self.sync(self.b, code=3)
        self.assertIn("new.md", error)
        self.assertIn("task.md", error)
        self.assertEqual((self.b / "task.md").read_text(), "keep")

    def test_identical_changes_are_safe(self):
        for repo in [self.a, self.b]:
            (repo / "task.md").write_text("same")
            (repo / repo.parent.name).touch()
            self.sync(repo)
        self.assertTrue((self.b / "linux").exists())

    def test_offline_snapshot_retry_and_lock(self):
        self.remote.rename(self.root / "gone")
        (self.a / "offline.md").touch()
        with (self.a / ".git/dev-sync.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.sync(self.a, "--refresh", code=5)
            self.assertIn("offline", self.git(self.a, "status", "--porcelain"))
        self.sync(self.a, code=2)
        self.assertFalse(self.git(self.a, "status", "--porcelain"))
        (self.root / "gone").rename(self.remote)
        self.sync(self.a)
        self.sync(self.b)
        self.assertTrue((self.b / "offline.md").exists())

    def test_edit_during_fetch_defers_checkout(self):
        (self.a / "task.md").write_text("remote change")
        self.sync(self.a)
        hook = self.b / ".git/hooks/reference-transaction"
        hook.write_text(
            '#!/bin/sh\nif [ "$1" = committed ]; then echo typing > task.md; fi\n'
        )
        hook.chmod(0o700)
        self.sync(self.b, code=5)
        hook.unlink()
        self.assertEqual((self.b / "task.md").read_text(), "typing\n")
        self.sync(self.b, code=3)
        self.assertEqual(self.git(self.b, "show", "HEAD:task.md"), "typing")

    def test_staged_and_unstaged_versions_survive(self):
        note = self.a / "task.md"
        note.write_text("partial edit")
        self.git(self.a, "add", note.name)
        note.write_text("further edits")
        self.sync(self.a, code=3)
        self.assertEqual(self.git(self.a, "show", ":task.md"), "partial edit")
        self.assertEqual(note.read_text(), "further edits")

    def test_non_main_checkout_is_left_alone(self):
        self.git(self.a, "switch", "-c", "manual")
        (self.a / "unpublished.md").touch()
        self.sync(self.a, code=4)
        self.assertIn("unpublished", self.git(self.a, "status", "--porcelain"))

    def test_no_automatic_commits_during_manual_resolution(self):
        (self.a / "task.md").write_text("unresolved")
        (self.a / ".git/MERGE_HEAD").write_text(
            self.git(self.a, "rev-parse", "HEAD")
        )
        self.sync(self.a, code=3)
        self.assertIn("task.md", self.git(self.a, "status", "--porcelain"))

    def test_missing_vault_and_unconfigured_remote(self):
        self.sync(self.root / "other/dev-mem", code=4)
        self.git(self.a, "remote", "remove", "origin")
        (self.a / "local.md").touch()
        self.sync(self.a, code=2)
        self.assertIn("local.md", self.git(self.a, "ls-tree", "HEAD"))


if __name__ == "__main__":
    unittest.main()
