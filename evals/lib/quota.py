"""Provider-independent quota admission and per-session accounting."""

import time
from datetime import datetime

from lib.experiment import save

WINDOWS = ("five_hour", "weekly")
ROUNDING = 1  # percentage point of headroom beyond the historical peak


class Paused(Exception):
    """No session was admitted; the caller can checkpoint and exit."""


def estimate(history, remaining):
    """Extrapolate each window from sessions that measured it, in points."""
    estimates = {}
    for name in WINDOWS:
        costs = [delta[name] for delta in history if name in delta]
        if costs:
            estimates[name] = sum(costs) / len(costs) * remaining
    return estimates


def _reset(window):
    reset = datetime.fromisoformat(window["reset"])
    if reset.tzinfo is None:
        raise ValueError("reset timestamp has no timezone")
    return reset.timestamp()


class Budget:
    """Schedule one run against both windows; reserves are unused percentages.

    read() supplies a complete snapshot or None on provider failure. History
    is the caller's list of measured deltas and is updated in place.
    """

    def __init__(self, root, read, reserves, auto_resume, history, remaining):
        self.root = root
        self.read = read
        self.limits = {name: 100 - reserves[name] for name in WINDOWS}
        self.auto_resume = auto_resume
        self.history = history
        self.remaining = remaining
        self._preflight_done = False
        self._missing_after = False

    def _sample(self):
        sample = self.read()
        now = time.time()
        try:
            resets = {name: _reset(sample[name]) for name in WINDOWS}
            if all(type(sample[name]["percentUsed"]) in (float, int)
                   and 0 <= sample[name]["percentUsed"] <= 100 and resets[name] > now
                   for name in WINDOWS):
                return sample, resets
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            pass
        return None, {}

    def _preflight(self, sample):
        estimates = estimate(self.history, self.remaining)
        costs = ", ".join(f"{name}={cost:.2f}" for name, cost in estimates.items())
        print(f"Quota preflight: {self.remaining} remaining sessions; "
              f"estimated points: {costs or 'unknown'}", flush=True)
        if sample:
            for name, cost in estimates.items():
                available = max(0, self.limits[name] - sample[name]["percentUsed"])
                if cost > available:
                    print(f"Warning: remaining sessions unlikely to fit in {name} "
                          f"({cost:.2f} estimated points, {available:g} available before reset)",
                          flush=True)

    def before(self, session):
        """Record admission, optionally waiting once for a five-hour reset."""
        peak = {name: max((delta.get(name, 0) for delta in self.history), default=0)
                for name in WINDOWS}
        waited = False
        while True:
            sample, resets = (None, {}) if self._missing_after else self._sample()
            if not self._preflight_done:
                self._preflight(sample)
                self._preflight_done = True

            reason = None
            can_wait = False
            if self._missing_after:
                reason = "no fresh post-session reading; start a new run invocation to resume"
            elif sample is None:
                reason = "no fresh reading for both windows"
            else:
                # Weekly wins when both are blocked: a five-hour reset won't help.
                for name in reversed(WINDOWS):
                    used, limit = sample[name]["percentUsed"], self.limits[name]
                    needed = peak[name] + ROUNDING
                    if needed > limit:
                        reason = f"{name} budget cannot fit {needed:g} points even after reset"
                        break
                    if used >= limit or used + needed > limit:
                        reason = (f"{name} at {used:g}% (limit {limit:g}%, "
                                  f"largest session {peak[name]:g} points)")
                        can_wait = name == "five_hour" and self.auto_resume and not waited
                        break

            save(self.root / "quota.json", {"next": str(session), "usage": sample,
                                            "peak": peak, "paused": reason})
            if can_wait:
                delay = resets["five_hour"] - time.time()
                if delay > 0:
                    print(f"Quota: {reason}; waiting {delay:.0f}s for reset", flush=True)
                    time.sleep(delay)
                waited = True
            elif reason:
                raise Paused(f"Paused before {session}: {reason}")
            else:
                print("Quota:", *(f"{k}={sample[k]['percentUsed']}%" for k in WINDOWS),
                      flush=True)
                return sample

    def after(self, out, before):
        """Record accounting without blocking the caller's session checkpoint."""
        after, resets = self._sample()
        delta = {}
        if after is not None:
            for name in WINDOWS:
                change = after[name]["percentUsed"] - before[name]["percentUsed"]
                # The dashboard's reset timestamps can drift by a few seconds.
                if abs(resets[name] - _reset(before[name])) < 60 and change >= 0:
                    delta[name] = round(change, 2)
        save(out / "quota.json", {"before": before, "after": after, "delta": delta})
        self.history.append(delta)
        self.remaining -= 1
        self._missing_after |= after is None
        return delta
