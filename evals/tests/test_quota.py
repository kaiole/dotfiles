"""Offline checks with synthetic dashboard readings and a controllable clock."""

import io
import json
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


class Quota(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.log = self.enterContext(redirect_stdout(io.StringIO()))
        self.now = NOW
        self.enterContext(patch("lib.quota.time.time", side_effect=lambda: self.now))
        self.sleep = self.enterContext(patch("lib.quota.time.sleep", side_effect=self.advance))

    def advance(self, delay):
        self.now += delay

    def budget(self, *readings, auto=False, history=None, remaining=3):
        self.read = Mock(side_effect=readings)
        return Budget(self.root, self.read, {"five_hour": 15, "weekly": 20}, auto,
                      [] if history is None else history, remaining)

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
