"""Exercise the CLI, real Git and bubblewrap with no credentials or provider traffic."""

import io
import json
import os
import runpy
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from lib.agents import claude, pi
from lib.experiment import Session
from lib.sandbox import sandbox

main = runpy.run_path(str(Path(__file__).parents[1] / "run"))["main"]


def sample(used):
    return {name: {"percentUsed": used, "reset": "2099-01-01T00:00:00Z"}
            for name in ("five_hour", "weekly")}


class Runner(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "run"
        self.log = self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))
        self.read = Mock(return_value=sample(10))
        self.enterContext(patch.dict(main.__globals__, read_usage=self.read, history=lambda *_: []))
        self.addCleanup(os.umask, os.umask(0o077))
        self.sessions = []
        for adapter in (pi, claude):
            self.enterContext(patch.object(adapter, "version", return_value="test"))
            self.enterContext(patch.object(adapter, "run", self.agent))

    def cli(self, suite, *args):
        with patch.object(sys, "argv", ["run", suite, "--out", str(self.root), *args]):
            main()

    def agent(self, session, repo, out, cfg, skill):
        self.sessions.append(session)
        self.assertFalse((repo / ".hidden").exists())
        if skill:
            self.assertTrue((skill / "init").is_file())
        if session.previous:
            self.assertEqual((repo / "state").read_text(), session.previous)
        else:
            self.assertFalse((repo / "state").exists())
        (repo / "state").write_text(session.key)
        (out / "transcript.txt").write_text(session.prompt)
        return {"turns": 1}

    def test_offline_plans(self):
        for suite, size in (("skel", 33), ("global-instructions", 84)):
            for agent in ("pi", "claude"):
                self.cli(suite, "--agent", agent)
                self.assertIn(f"{size} sessions", self.log.getvalue())
        self.assertFalse(self.root.exists())
        self.assertFalse(self.sessions)
        self.read.assert_not_called()
        pi.version.assert_not_called()
        claude.version.assert_not_called()

    def test_weekly_only_rejected_for_claude_and_custom_readers(self):
        reader = self.root.parent / "reader"
        reader.touch()
        self.read.return_value = {"weekly": sample(10)["weekly"]}
        for agent, options in (("claude", ()), ("pi", ("--quota-command", str(reader)))):
            self.root = self.root.parent / agent
            with self.assertRaises(SystemExit) as stop:
                self.cli("global-instructions", "--pilot", "--live", "--agent", agent, *options)
            self.assertEqual(stop.exception.code, 3)
            self.assertNotIn("lib/codex.mjs", json.loads((self.root / "run.json").read_text())["inputs"])
        self.assertFalse(self.sessions)

    def test_builtin_codex_pins_windows_until_resume(self):
        opts = ("global-instructions", "--agent", "pi", "--pilot", "--live")
        week = {"weekly": sample(10)["weekly"]}
        self.read.side_effect = [week, sample(10), sample(10), sample(11)]
        with patch("lib.sandbox.sandbox", return_value=Mock(stdout="", stderr="", returncode=0)):
            with self.assertRaises(SystemExit) as stop:
                self.cli(*opts)
            self.assertEqual(stop.exception.code, 3)
            self.assertEqual(len(self.sessions), 1)
            first = self.root / self.sessions[0].key
            self.assertTrue((first / "meta.json").exists())
            self.assertEqual(json.loads((first / "quota.json").read_text()),
                             {"before": week, "after": None, "delta": {}})
            self.cli(*opts)
        self.assertEqual(len(self.sessions), 2)
        self.assertIn("Quota preflight: 1 remaining sessions", self.log.getvalue())
        inputs = json.loads((self.root / "run.json").read_text())["inputs"]
        self.assertIn("lib/codex.mjs", inputs)
        self.assertNotIn("../pi/picosystem/footer/usage.ts", inputs)

    def test_global_retry_and_resume(self):
        opts = ("global-instructions", "--agent", "pi", "--pilot", "--live")
        self.read.side_effect = [sample(70), sample(78), sample(78)]
        with self.assertRaises(SystemExit) as stop:
            self.cli(*opts)
        self.assertEqual(stop.exception.code, 3)
        self.assertEqual(len(self.sessions), 1)
        first = self.root / self.sessions[0].key
        self.assertTrue(self.sessions[0].instructions)
        self.assertIn("state", (first / "diff.patch").read_text())
        self.assertEqual(json.loads((first / "meta.json").read_text())["checks"],
                         {"check": 0, "hidden_check": 0})
        self.assertFalse((first / "repo/sma-backtest/.hidden").exists())
        self.read.side_effect = None
        with patch.object(pi, "run", side_effect=RuntimeError("failed agent")), self.assertRaises(RuntimeError):
            self.cli(*opts)
        self.cli(*opts)
        self.assertEqual(len(self.sessions), 2)
        self.assertFalse(self.sessions[1].instructions)
        failed, = self.root.glob("*/baseline/1.incomplete-*/invalid.json")
        self.assertTrue(failed.with_name("quota.json").exists())
        self.read.reset_mock()
        self.cli(*opts)
        self.read.assert_not_called()
        for flag, value in (("--effort", "low"), ("--arms", "baseline,v2"), ("--model", "other")):
            with self.assertRaisesRegex(ValueError, "not a matching run"):
                self.cli(*opts, flag, value)
        self.assertEqual(len(self.sessions), 2)

    def test_skel_pilot_and_complete_resume(self):
        opts = ("skel", "--agent", "claude", "--pilot", "--live")
        self.cli(*opts)
        self.assertEqual(len(self.sessions), 11)
        self.assertEqual([s.key for s in self.sessions if s.skill], ["skel/1/init"])
        self.assertTrue(all(s.instructions for s in self.sessions))
        self.assertEqual(self.read.call_count, 22)
        self.cli(*opts)
        self.assertEqual(self.read.call_count, 22)
        self.assertEqual((self.root / "index.md").read_text().count("transcript.txt"), 11)

    def test_resume_rejects_changed_inputs(self):
        opts = ("global-instructions", "--pilot", "--live", "--arms", "baseline")
        reader = self.root.parent / "reader"
        reader.write_text("first version")
        self.cli(*opts, "--quota-command", str(reader))
        reader.write_text("second version")
        with self.assertRaisesRegex(ValueError, "not a matching run"):
            self.cli(*opts, "--quota-command", str(reader))
        self.assertEqual(len(self.sessions), 1)

    def test_other_pi_provider_needs_quota_reader(self):
        with self.assertRaisesRegex(ValueError, "quota-command"):
            self.cli("skel", "--live", "--model", "other/model")
        self.read.assert_not_called()


class Adapters(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.session = Session("case", "project", "hello", "my instructions")

    def test_pi_verifies_arm_completion_and_model(self):
        cfg = {"model": "provider/id", "effort": "high"}
        context = '<project_instructions path="/agent/AGENTS.md">my instructions</project_instructions>'
        messages = [{"role": "system", "sections": {"project_context": context}},
                    {"role": "assistant", "provider": "provider", "model": "id", "content": [],
                     "thinkingLevel": "high", "stopReason": "stop"}]
        events = [{"type": "message_end", "message": m} for m in messages]
        events.append({"type": "agent_settled", "aborted": False})
        self.assertTrue(pi.validate(self.session, self.out, cfg, "prompt", events)["loaded_global"])
        for target, key, value in ((messages[0], "sections", {}), (messages[1], "model", "wrong"),
                                   (messages[1], "thinkingLevel", "low"), (events[-1], "aborted", True)):
            with patch.dict(target, {key: value}), self.assertRaises(RuntimeError):
                pi.validate(self.session, self.out, cfg, "prompt", events)

    def test_claude_records_and_checks_instructions(self):
        cfg = {"model": "id", "version": "test"}
        events = [{"type": "system", "subtype": "init", "claude_code_version": "test", "model": "id"},
                  {"type": "result", "is_error": False, "modelUsage": {"id": {}}, "num_turns": 1}]
        log = claude.MARKER + " my instructions"
        self.assertTrue(claude.validate(self.session, self.out, cfg, "p", events, log, None)["loaded_global"])
        for invalid in ("", "my instructions", claude.MARKER):
            with self.assertRaises(RuntimeError):
                claude.validate(self.session, self.out, cfg, "p", events, invalid, None)

    def test_claude_usage_maps_both_windows(self):
        payload = {"five_hour": {"utilization": 8, "resets_at": "later"},
                   "seven_day": {"utilization": 54, "resets_at": "next week"}}
        response = Mock(status=200)
        response.read.return_value = json.dumps(payload).encode()
        with patch.object(claude, "oauth_token", return_value="test"), \
                patch("http.client.HTTPSConnection") as connection:
            connection.return_value.getresponse.return_value = response
            self.assertEqual(claude.usage(), {"five_hour": {"percentUsed": 8, "reset": "later"},
                                               "weekly": {"percentUsed": 54, "reset": "next week"}})
            response.status = 429
            self.assertIsNone(claude.usage())

    def test_sandbox_does_not_expose_host_files_or_environment(self):
        repo = self.out / "repo"
        repo.mkdir()
        (self.out / "private").touch()
        with patch.dict(os.environ, SECRET="not for children"):
            cmd = ('test ! -e ../private; test ! -e "$1"; test -z "$SECRET"; '
                   'test "$HOME" = /home/dev; test ! -e /agent; test ! -e /probe.py')
            sandbox(repo, ["sh", "-ec", cmd, "check", self.out / "private"])
