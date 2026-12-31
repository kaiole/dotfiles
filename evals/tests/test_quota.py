"""Offline checks with synthetic dashboard readings and a controllable clock."""

import io
import json
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import Mock, patch

from lib.quota import Budget, Paused, estimate

NOW = 1_900_000_000


def sample(hours, week, hour_reset=NOW + 30, week_reset=NOW + 600):
    return {
        name: {"percentUsed": used, "reset": datetime.fromtimestamp(reset, UTC).isoformat()}
        for name, used, reset in (("five_hour", hours, hour_reset), ("weekly", week, week_reset))
    }


@unittest.skipUnless(shutil.which("node"), "requires Node.js")
class CodexDashboard(unittest.TestCase):
    def test_only_confirmed_weekly_plans_may_omit_the_five_hour_limit(self):
        def window(seconds, **changes):
            return {"limit_window_seconds": seconds, "used_percent": 25, "reset_at": 4102444800, **changes}

        def dashboard(first, second, plan="prolite"):
            return {"plan_type": plan, "rate_limit": {"primary_window": first, "secondary_window": second}}

        week, hours = window(604800), window(18000, used_percent=0)
        cases = [
            dashboard(week, None), dashboard(week, None, "pro"),
            dashboard(hours, week, "plus"), dashboard(week, hours),
            dashboard(week, None, "plus"), dashboard(week, None, None),
            dashboard(week, None, "Pro"), dashboard(week, None, "prolite "),
            {"plan_type": "pro", "rate_limit": {"primary_window": week}},
            dashboard(hours, None), dashboard(None, week), dashboard(week, week), dashboard(hours, hours),
            dashboard(window(3600), None), dashboard(window("604800"), None),
            dashboard(week, window(18000, reset_at=0)), dashboard(hours, window(604800, used_percent=101)),
            dashboard(window(604800, used_percent=-1), None), dashboard(window(604800, reset_at=0), None),
            dashboard(window(604800, used_percent="25"), None), dashboard(window(604800, reset_at=None), None),
        ]
        script = """
            import { quota } from './lib/codex.mjs';
            console.log(JSON.stringify(JSON.parse(process.argv[1]).map(quota)));
        """
        results = json.loads(subprocess.check_output(
            [shutil.which("node"), "--input-type=module", "-e", script, json.dumps(cases)],
            cwd=Path(__file__).parents[1], env={"PI_OFFLINE": "1"}))
        weekly = {"weekly": {"percentUsed": 25, "reset": "2100-01-01T00:00:00.000Z"}}
        dual = {**weekly, "five_hour": {**weekly["weekly"], "percentUsed": 0}}
        self.assertEqual(results, [weekly, weekly, dual, dual] + [None] * (len(cases) - 4))

    def test_reader_uses_the_refreshed_account_and_honors_offline_mode(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        install = home / ".pi/agent/install"
        sdk = install / "releases/test/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
        sdk.parent.mkdir(parents=True)
        (install / "current-version").write_text("test")
        cli = home / "pi"
        cli.write_text('#!/bin/sh\n: > "$HOME/refreshed"\n')
        cli.chmod(0o700)
        # Preload the stub to replace fetch before the reader runs. No host login or HTTP.
        sdk.write_text("""
            const fs = require('node:fs');
            exports.readStoredCredential = provider => {
                if (provider !== 'openai-codex') return;
                const fresh = fs.existsSync(`${process.env.HOME}/refreshed`);
                return {type: 'oauth', access: fresh ? 'new' : 'old', expires: fresh ? Date.now() + 120000 : 0,
                        accountId: fresh && process.env.SWITCH ? 'other' : 'test'};
            };
            globalThis.fetch = async (url, {headers, redirect, signal}) => {
                fs.writeFileSync(`${process.env.HOME}/requested`, '');
                if (url !== 'https://chatgpt.com/backend-api/wham/usage' || redirect !== 'error' ||
                    !(signal instanceof AbortSignal) || headers.Authorization !== 'Bearer new' ||
                    headers['ChatGPT-Account-Id'] !== 'test') throw Error('unexpected request');
                return Response.json({plan_type: 'pro', rate_limit: {secondary_window: null,
                    primary_window: {limit_window_seconds: 604800, used_percent: 10, reset_at: 4102444800}}});
            };
        """)

        def read(**env):
            return subprocess.run([shutil.which("node"), "--require", sdk, "lib/codex.mjs"],
                                  cwd=Path(__file__).parents[1], env={"HOME": home, "PATH": home, **env},
                                  capture_output=True, timeout=10)

        self.assertEqual(read(PI_OFFLINE="1").returncode, 1)
        self.assertFalse((home / "refreshed").exists())
        changed = read(SWITCH="1")
        self.assertEqual((changed.returncode, changed.stdout, changed.stderr), (1, b"", b""))
        self.assertFalse((home / "requested").exists())
        (home / "refreshed").unlink()
        fresh = read()
        self.assertEqual(fresh.returncode, 0, fresh.stderr)
        self.assertEqual(json.loads(fresh.stdout)["weekly"]["percentUsed"], 10)


class Quota(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.log = self.enterContext(redirect_stdout(io.StringIO()))
        self.now = NOW
        self.enterContext(patch("lib.quota.time.time", side_effect=lambda: self.now))
        self.sleep = self.enterContext(patch("lib.quota.time.sleep", side_effect=self.advance))

    def advance(self, delay):
        self.now += delay

    def budget(self, *readings, auto=False, history=None, remaining=3, allow_weekly_only=False):
        self.read = Mock(side_effect=readings)
        return Budget(self.root, self.read, {"five_hour": 15, "weekly": 20}, auto,
                      [] if history is None else history, remaining, allow_weekly_only=allow_weekly_only)

    def decision(self):
        return json.loads((self.root / "quota.json").read_text())

    def test_estimate_uses_only_measured_windows(self):
        history = [{"five_hour": 0, "weekly": 3}, {}, {"five_hour": 4}]
        self.assertEqual(estimate(history, 3), {"five_hour": 6, "weekly": 9})
        self.assertEqual(estimate([history[-1]], 2), {"five_hour": 8})
        self.assertEqual(estimate([], 3), {})
        self.assertEqual(estimate(history, 0), {"five_hour": 0, "weekly": 0})

    def test_peak_and_rounding_with_different_reserves(self):
        edge = sample(76, 77)
        budget = self.budget(edge, sample(76.01, 77), sample(76, 77.01),
                             history=[{"five_hour": 8}, {"five_hour": 2, "weekly": 2}])
        self.assertEqual(budget.before("arm/first"), edge)
        self.assertEqual(self.decision(), {"next": "arm/first", "usage": edge,
                                           "peak": {"five_hour": 8, "weekly": 2}, "paused": None})
        for name in ("five_hour", "weekly"):
            with self.assertRaisesRegex(Paused, name):
                budget.before("arm/next")
        self.sleep.assert_not_called()
        self.assertEqual(self.log.getvalue().count("Quota preflight"), 1)
        self.assertIn("Warning: remaining sessions unlikely to fit in five_hour", self.log.getvalue())

    def test_auto_resume_waits_then_reads_again(self):
        blocked = sample(85, 5)
        fresh = sample(0, 5, hour_reset=NOW + 300)
        budget = self.budget(blocked, fresh, auto=True)

        def wake(delay):
            self.assertEqual(self.decision()["usage"], blocked)
            self.assertIn("five_hour", self.decision()["paused"])
            self.advance(delay)

        self.sleep.side_effect = wake
        self.assertEqual(budget.before("first"), fresh)
        self.sleep.assert_called_once_with(30)
        self.assertEqual(self.read.call_count, 2)
        self.assertIsNone(self.decision()["paused"])
        self.assertEqual(self.decision()["usage"], fresh)

    def test_weekly_only_accounts_for_usage_and_pauses_without_waiting(self):
        def weekly(used):
            return {"weekly": sample(0, used)["weekly"]}

        history = [{"five_hour": 90, "weekly": 1}]
        budget = self.budget(weekly(72), weekly(76), weekly(76), auto=True, history=history,
                             allow_weekly_only=True)
        out = self.root / "first"
        out.mkdir()
        self.assertEqual(budget.after(out, budget.before("first")), {"weekly": 4})
        with self.assertRaisesRegex(Paused, "weekly at 76%"):
            budget.before("second")
        self.assertEqual(self.decision()["peak"], {"weekly": 4})
        self.assertNotIn("five_hour", self.log.getvalue())
        self.sleep.assert_not_called()

    def test_weekly_only_requires_opt_in_and_a_stable_complete_snapshot(self):
        dual = sample(10, 20)
        week = {"weekly": dual["weekly"]}
        with self.assertRaisesRegex(Paused, "no fresh reading"):
            self.budget(week).before("first")
        for invalid in ({}, {"weekly": sample(0, 1, week_reset=NOW)["weekly"]},
                        {"five_hour": dual["five_hour"]}, {**week, "five_hour": None}):
            with self.assertRaisesRegex(Paused, "no fresh reading"):
                self.budget(invalid, allow_weekly_only=True).before("first")
        for before, after in ((dual, week), (week, dual)):
            budget = self.budget(before, after, allow_weekly_only=True)
            out = self.root / "first"
            out.mkdir(exist_ok=True)
            self.assertEqual(budget.after(out, budget.before("first")), {})
            with self.assertRaisesRegex(Paused, "no fresh post-session"):
                budget.before("second")
            self.assertEqual(self.read.call_count, 2)

    def test_dual_cannot_drop_five_hour_on_wake(self):
        budget = self.budget(sample(90, 10), {"weekly": sample(0, 10)["weekly"]},
                             auto=True, allow_weekly_only=True)
        with self.assertRaisesRegex(Paused, "no fresh reading"):
            budget.before("first")
        self.sleep.assert_called_once_with(30)

    def test_weekly_precedes_five_hour(self):
        budget = self.budget(sample(90, 80), auto=True)
        with self.assertRaisesRegex(Paused, "weekly"):
            budget.before("first")
        self.sleep.assert_not_called()

    def test_no_sleep_on_missing_stale_or_impossible(self):
        for reading, history, reason in (
            (None, [], "no fresh reading"),
            ({"five_hour": sample(90, 0)["five_hour"]}, [], "no fresh reading"),
            (sample(90, 0, week_reset=NOW), [], "no fresh reading"),
            (sample(90, 0, hour_reset=NOW), [], "no fresh reading"),
            (sample(90, 0), [{"five_hour": 85}], "cannot fit"),
        ):
            with self.subTest(reading=reading, history=history):
                budget = self.budget(reading, auto=True, history=history)
                with self.assertRaisesRegex(Paused, reason):
                    budget.before("first")
        self.sleep.assert_not_called()

    def test_stale_at_wake_pauses_without_more_sleep(self):
        blocked = sample(90, 5)
        budget = self.budget(blocked, blocked, auto=True)
        with self.assertRaisesRegex(Paused, "no fresh reading"):
            budget.before("first")
        self.sleep.assert_called_once_with(30)
        self.assertIsNone(self.decision()["usage"])

    def test_after_excludes_reset_and_decrease_but_tolerates_reset_drift(self):
        first = sample(10, 20)
        reset = sample(11, 22.123, hour_reset=NOW + 300, week_reset=NOW + 602)
        dip = sample(10, 22.123, hour_reset=NOW + 300, week_reset=NOW + 602)
        history = []
        budget = self.budget(first, reset, reset, dip, history=history)
        out = self.root / "first"
        out.mkdir()
        delta = budget.after(out, budget.before("first"))
        self.assertEqual(delta, {"weekly": 2.12})
        self.assertEqual(json.loads((out / "quota.json").read_text()),
                         {"before": first, "after": reset, "delta": delta})
        out = self.root / "second"
        out.mkdir()
        self.assertEqual(budget.after(out, budget.before("second")), {"weekly": 0})
        self.assertEqual(self.decision()["peak"], {"five_hour": 0, "weekly": 2.12})
        self.assertEqual(history, [{"weekly": 2.12}, {"weekly": 0}])

    def test_missing_after_allows_checkpoint_but_blocks_next_session(self):
        reading = sample(10, 20)
        history = []
        budget = self.budget(reading, None, reading, auto=True, history=history)
        out = self.root / "first"
        out.mkdir()
        self.assertEqual(budget.after(out, budget.before("first")), {})
        self.assertEqual(json.loads((out / "quota.json").read_text()),
                         {"before": reading, "after": None, "delta": {}})
        self.assertEqual(history, [{}])
        (out / "meta.json").write_text("{}")
        with self.assertRaisesRegex(Paused, "no fresh post-session reading"):
            budget.before("second")
        self.assertEqual(self.decision()["next"], "second")
        self.assertEqual(self.read.call_count, 2)
        self.sleep.assert_not_called()
        self.assertEqual(self.budget(reading, history=history).before("second"), reading)
