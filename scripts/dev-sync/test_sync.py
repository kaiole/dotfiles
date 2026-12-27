"""Exercise two machines with real Git, isolated homes and a local bare remote."""

import fcntl
import json
import os
import runpy
import socket
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

COMMAND = Path(__file__).resolve().with_name("dev-sync")
use_macos_agent = runpy.run_path(str(COMMAND))["use_macos_agent"]


class AgentTest(unittest.TestCase):
    @patch("subprocess.check_output")
    def test_skip_lookup_with_forwarded_agent_or_on_linux(self, lookup):
        forwarded = {"SSH_AUTH_SOCK": "/forwarded"}
        with patch.object(sys, "platform", "darwin"):
            use_macos_agent(forwarded)
        with patch.object(sys, "platform", "linux"):
            use_macos_agent({})
        lookup.assert_not_called()
        self.assertEqual(forwarded["SSH_AUTH_SOCK"], "/forwarded")

    @patch("sys.platform", "darwin")
    @patch("subprocess.check_output")
    def test_use_gui_agent_when_missing(self, lookup):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "agent")
            lookup.return_value = f"\tSSH_AUTH_SOCK => {path}\n".encode()
            env = {}
            with socket.socket(socket.AF_UNIX) as agent:
                agent.bind(path)
                use_macos_agent(env)
            self.assertEqual(env, {"SSH_AUTH_SOCK": path})
        service = f"gui/{os.getuid()}/com.openssh.ssh-agent"
        self.assertEqual(
            lookup.call_args.args[0], ["/bin/launchctl", "print", service]
        )

    @patch("sys.platform", "darwin")
    @patch("subprocess.check_output")
    def test_missing_gui_agent_is_optional(self, lookup):
        env = {}
        lookup.return_value = b"SSH_AUTH_SOCK => /dev/null\n"
        use_macos_agent(env)
        lookup.side_effect = subprocess.TimeoutExpired("launchctl", 1)
        use_macos_agent(env)
        self.assertEqual(env, {})


class VaultTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.remote = self.root / "private.git"
        self.a = self.root / "linux/mem"
        self.b = self.root / "mac/mem"
        self.env = {
            "PATH": os.environ["PATH"],
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "a@example.org",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "a@example.org",
            "GIT_ALLOW_PROTOCOL": "file",
            "SSH_AUTH_SOCK": os.devnull,  # Don't query the real GUI agent.
        }
        self.git(self.root, "init", "-b", "main", str(self.a))
        (self.a / "task.md").write_text("first\nsecond\nthird\n")
        (self.a / ".gitignore").write_text(".obsidian/\n")
        self.git(self.a, "add", ".")
        self.git(self.a, "commit", "-m", "initial")
        self.git(self.root, "clone", "--bare", str(self.a), str(self.remote))
        self.git(self.a, "remote", "add", "origin", str(self.remote))
        self.git(self.root, "clone", str(self.remote), str(self.b))
        for repo in (self.a, self.b):
            self.sync(repo, "--enable")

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


class SyncTest(VaultTest):
    def test_no_snapshot_or_publication_without_approved_private_origin(self):
        other = self.root / "other/mem"
        self.git(self.root, "clone", str(self.remote), str(other))
        (other / "unrelated.md").touch()
        self.sync(other, code=4)
        self.sync(other, "--refresh", code=4)
        self.assertIn("unrelated", self.git(other, "status", "--porcelain"))
        self.sync(other, "--enable")
        self.assertIn("unrelated", self.git(other, "status", "--porcelain"))
        self.git(other, "remote", "set-url", "--push", "origin", str(self.root))
        self.sync(other, code=4)
        self.assertIn("unrelated", self.git(other, "status", "--porcelain"))
        self.assertNotIn("unrelated", self.git(self.remote, "ls-tree", "HEAD"))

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
        self.sync(self.root / "other/mem", code=4)
        self.git(self.a, "remote", "remove", "origin")
        (self.a / "local.md").touch()
        self.sync(self.a, code=2)
        self.assertIn("local.md", self.git(self.a, "ls-tree", "HEAD"))


class NotesTest(VaultTest):
    def setUp(self):
        super().setUp()
        for name in ("idea", "mem"):
            (self.root / name).symlink_to(COMMAND.with_name("mem"))
        self.cfc = self.a.parent / "cfc"
        self.cfc.mkdir()
        # The private repository allows only Markdown and the policy itself.
        (self.a / ".gitignore").write_text("*\n!*/\n!*.md\n!/.gitignore\n")

    def cli(self, *args, repo=None, cwd=None, reply="", code=0):
        repo = repo or self.a
        result = subprocess.run(
            [self.root / args[0], *args[1:]],
            check=False,
            cwd=cwd or self.cfc,
            input=reply,
            text=True,
            capture_output=True,
            timeout=10,
            env={**self.env, "HOME": str(repo.parent)},
        )
        self.assertEqual(result.returncode, code, result.stderr)
        return (result.stderr if code else result.stdout).strip()

    def note(self, tool="idea", name="draft", cwd=None):
        readme = Path(self.cli(tool, "new", name, cwd=cwd))
        self.assertEqual(readme.name, "README.md")
        readme.write_text("private text")
        return readme.parent

    def test_canonical_workspace_and_isolation(self):
        project = self.a.parent / "projects/my app"
        self.git(self.root, "init", str(project))
        child = project / "src"
        child.mkdir()
        alias = self.a.parent / "alias"
        alias.symlink_to(child)
        draft = self.note(cwd=alias)
        self.assertEqual(draft, self.a / "ideas/projects/my app/draft")
        (draft / "extra").mkdir()
        (draft / "extra/README.md").touch()
        work = self.note("mem", cwd=child)
        self.assertEqual(work, self.a / "dev/projects/my app/draft")
        self.assertEqual(self.cli("mem", "list"), "projects/my app/draft")
        self.assertEqual(
            json.loads(self.cli("idea", "list", "--json")),
            ["projects/my app/draft"],
        )
        self.cli("idea", "new", "draft", cwd=child, code=1)
        self.assertEqual((draft / "README.md").read_text(), "private text")
        self.cli("idea", "start", "draft")
        self.assertEqual(self.cli("idea", "list"), "")
        self.assertEqual(self.cli("mem", "list"), "projects/my app/draft")
        self.assertTrue((draft / "extra/README.md").is_file())

    def test_safe_paths_and_duplicate_names(self):
        for cwd in (self.a, self.a.parent, self.root):
            self.cli("idea", "new", "invalid", cwd=cwd, code=1)
        self.cli("idea", "new", "../bad", code=1)
        (self.a / "ideas").symlink_to(self.root)
        self.cli("idea", "new", "escape", code=1)
        (self.a / "ideas").unlink()
        draft = self.note()
        (draft.parent / "alias").symlink_to(draft)
        (draft.parent / "linked").mkdir()
        (draft.parent / "linked/README.md").symlink_to(draft / "README.md")
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")
        other = self.a.parent / "other"
        other.mkdir()
        self.note(cwd=other)
        self.assertIn("ambiguous", self.cli("idea", "start", "draft", code=1))
        self.assertEqual(
            self.cli("idea", "complete", "start").splitlines(),
            ["cfc/draft", "other/draft"],
        )
        self.cli("idea", "start", "other/draft")
        self.assertEqual(self.cli("idea", "complete", "start"), "draft")
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")

    def test_archive_is_a_view_over_synced_edits_not_checkout_times(self):
        draft = self.note()
        work = self.note("mem")
        self.env["GIT_COMMITTER_DATE"] = "2020-01-01T12:00:00Z"
        self.sync(self.a)
        del self.env["GIT_COMMITTER_DATE"]
        self.sync(self.b)
        for repo in (self.a, self.b):
            self.assertEqual(self.cli("idea", "list", repo=repo), "")
            self.assertEqual(
                self.cli("idea", "list", "--all", repo=repo),
                "archived\tcfc/draft",
            )
            self.assertEqual(self.cli("mem", "list", repo=repo), "cfc/draft")
        self.assertTrue(work.is_dir())
        (draft / "details.md").touch()
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")
        (draft / "details.md").unlink()
        self.cli("idea", "keep", "draft")
        self.sync(self.a)
        self.sync(self.b)
        self.assertEqual(self.cli("idea", "list", repo=self.b), "cfc/draft")
        self.cli("idea", "start", "draft", repo=self.b)
        self.sync(self.b)
        self.sync(self.a)
        self.assertEqual(
            self.cli("idea", "list", "--all"), "started\tcfc/draft"
        )
        self.assertTrue(draft.is_dir())
        self.cli("idea", "keep", "draft")
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")

    def test_resolving_an_old_conflict_counts_as_activity(self):
        draft = self.note()
        self.env["GIT_COMMITTER_DATE"] = "2020-01-01T12:00:00Z"
        self.git(self.a, "add", ".")
        self.git(self.a, "commit", "-m", "draft")
        self.git(self.a, "switch", "-c", "other")
        (draft / "README.md").write_text("other")
        self.git(self.a, "commit", "-am", "other version")
        self.git(self.a, "switch", "main")
        (draft / "README.md").write_text("local")
        self.git(self.a, "commit", "-am", "local version")
        del self.env["GIT_COMMITTER_DATE"]
        self.assertEqual(self.cli("idea", "list"), "")
        with self.assertRaises(subprocess.CalledProcessError):
            self.git(self.a, "merge", "other")
        (draft / "README.md").write_text("new resolution")
        self.git(self.a, "commit", "-am", "resolve")
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")

    def test_explicit_trash_and_restore_across_machines(self):
        draft = self.note()
        self.note("mem")
        self.cli("idea", "start", "draft")
        self.cli("idea", "scrap", "draft", reply="n\n", code=1)
        self.assertFalse((draft / ".trash.md").exists())
        self.cli("idea", "scrap", "draft", reply="y\n")
        self.cli("mem", "retire", "--yes", "cfc/draft")
        self.sync(self.a)
        self.sync(self.b)
        self.assertEqual(self.cli("mem", "list", repo=self.b), "")
        self.assertEqual(self.cli("idea", "complete", "keep", repo=self.b), "")
        self.assertEqual(
            self.cli("mem", "complete", "restore", repo=self.b).splitlines(),
            ["dev/cfc/draft", "ideas/cfc/draft"],
        )
        self.cli("mem", "restore", "dev/cfc/draft", repo=self.b)
        self.cli("idea", "restore", "draft", repo=self.b)
        self.sync(self.b)
        self.sync(self.a)
        self.assertEqual(self.cli("mem", "list"), "cfc/draft")
        self.assertEqual(
            self.cli("idea", "list", "--all"), "started\tcfc/draft"
        )

    def test_purge_only_expired_tracked_notes_after_reconciliation(self):
        special = self.a.parent / "my [ab]"
        special.mkdir()
        old = self.note(cwd=special)
        other = self.a.parent / "my a"
        other.mkdir()
        safe = self.note(cwd=other)
        effort = self.note("mem")
        started = self.note(name="started")
        self.cli("idea", "start", "started")
        fresh = self.note(name="fresh")
        malformed = self.note(name="malformed")
        self.cli("idea", "scrap", "--yes", "fresh")
        (malformed / ".trash.md").write_text("not a timestamp")
        stamp = datetime.now(timezone.utc) - timedelta(days=31)
        for folder in (old, effort):
            (folder / "details.md").touch()
            (folder / ".trash.md").write_text(stamp.isoformat())
        self.sync(self.a, "--refresh")
        self.assertTrue(old.is_dir())
        self.remote.rename(self.root / "absent")
        self.sync(self.a, code=2)
        self.assertTrue(old.is_dir())
        (self.root / "absent").rename(self.remote)
        self.sync(self.a)
        self.sync(self.b)
        for folder in (old, effort):
            self.assertFalse(folder.exists())
            self.assertFalse((self.b / folder.relative_to(self.a)).exists())
        for folder in (fresh, safe, started, malformed):
            self.assertTrue(folder.is_dir())
        self.assertIn(
            "private text",
            self.git(self.a, "show", "HEAD^:dev/cfc/draft/README.md"),
        )

    def test_overlapping_mirrors_do_not_merge_or_purge(self):
        top = self.note(name="nested")
        (top / ".trash.md").write_text("2000-01-01T00:00:00+00:00")
        child = self.b.parent / "cfc/nested"
        child.mkdir(parents=True)
        readme = Path(self.cli("idea", "new", "other", cwd=child, repo=self.b))
        readme.touch()
        self.sync(self.b)
        self.assertIn("overlapping", self.sync(self.a, code=3))
        self.assertTrue(top.is_dir())
        self.assertTrue(readme.is_file())
        self.assertFalse((top / "other").exists())

    def test_case_collisions_are_rejected_before_checkout(self):
        self.note(name="draft")
        child = self.b.parent / "cfc"
        child.mkdir()
        Path(self.cli("idea", "new", "Draft", cwd=child, repo=self.b)).touch()
        self.sync(self.b)
        self.assertIn("non-portable", self.sync(self.a, code=3))
        self.assertEqual(self.cli("idea", "list"), "cfc/draft")

    def test_cli_stops_during_manual_merge(self):
        draft = self.note()
        (self.a / ".git/MERGE_HEAD").write_text(
            self.git(self.a, "rev-parse", "HEAD")
        )
        self.cli("idea", "scrap", "--yes", "draft", code=1)
        self.assertFalse((draft / ".trash.md").exists())

    def test_concurrent_restore_and_purge_conflict(self):
        draft = self.note()
        (draft / ".trash.md").write_text("2000-01-01T00:00:00+00:00")
        self.git(self.a, "add", ".")
        self.git(self.a, "commit", "-m", "old trash")
        self.git(self.a, "push", "origin", "main")
        self.sync(self.b, "--refresh")
        self.cli("idea", "restore", "draft", repo=self.b)
        self.sync(self.a)
        self.assertFalse(draft.exists())
        self.assertIn(".note.md", self.sync(self.b, code=3))
        self.assertEqual(self.cli("idea", "list", repo=self.b), "cfc/draft")

    def test_restore_on_another_machine_wins_before_purge(self):
        draft = self.note()
        self.cli("idea", "scrap", "-y", "draft")
        self.sync(self.a)
        self.sync(self.b)
        # Simulate an expired marker already in both histories, before
        # the next background sync. Restore on B and publish it first.
        (draft / ".trash.md").write_text("2020-01-01T00:00:00+00:00")
        self.git(self.a, "commit", "-am", "age marker")
        self.git(self.a, "push", "origin", "main")
        os.utime(self.b / ".git/dev-sync.fresh", (0, 0))
        self.sync(self.b, "--refresh")
        self.cli("idea", "restore", "draft", repo=self.b)
        self.sync(self.b)
        self.sync(self.a)
        self.assertTrue((draft / "README.md").exists())
        self.assertFalse((draft / ".trash.md").exists())


if __name__ == "__main__":
    unittest.main()
