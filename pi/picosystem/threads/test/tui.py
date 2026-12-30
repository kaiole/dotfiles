#!/usr/bin/env python3
"""Offline acceptance: python3 test/tui.py [-k kill]. Needs pi, Node, git and tmux.
-k notifi runs the navigation case with script and the existing release binary only.
"""

import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from uuid import uuid4

THREADS = Path(__file__).resolve().parents[1]
NOTIFI = THREADS.parents[2] / "scripts/notifi/target/release/notifi"
SCRIPT = shutil.which("script")


class ThreadsTUI(unittest.TestCase):
    def setUp(self):
        # Short socket paths even on macOS. Whitelist the environment: in particular
        # no host credentials, Pi settings, session, tmux socket, desktop or bus.
        temp = tempfile.TemporaryDirectory(prefix="threads-", dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.root = root = Path(temp.name).resolve()
        self.agent = root / "agent"
        self.agent.mkdir()
        self.events = root / "events"
        self.events.touch()
        # No fallback to host helpers, even for a late dismiss during teardown.
        for name in ("pi", "node", "tmux", "git", "readlink", "bash"):
            executable = shutil.which(name)
            self.assertIsNotNone(executable, f"Missing executable: {name}")
            (root / name).symlink_to(Path(executable).absolute())
        (root / "run").mkdir(mode=0o700)
        self.env = {
            "HOME": str(root), "PATH": str(root), "SHELL": "/bin/sh",
            "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "TMPDIR": str(root),
            "TMUX_TMPDIR": str(root), "XDG_RUNTIME_DIR": str(root / "run"),
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={root}/none",
            "PI_OFFLINE": "1", "npm_config_offline": "true", "THREADS_TUI_DIR": str(root),
        }
        self.parent = root / "parent"
        self.child = root / "child checkout"
        for path in (self.parent, self.child):
            subprocess.run(["git", "init", "-q", "--template=", path], env=self.env, check=True)
        # Make the child pass a real project-trust prompt before receiving work.
        (self.child / ".pi").mkdir()
        (self.child / ".pi/settings.json").write_text("{}")
        self.decisions = self.child / "decisions.txt"
        self.decisions.write_text("END\n")

    def start_server(self, navigation):
        wrapper = '#!/bin/sh\nprintf "%s %s\\n" "$TMUX_PANE" "$*" >> "$THREADS_TUI_DIR/events"\n'
        if navigation:
            # Desktop policy reads the server's global environment, not the client's.
            self.env["SSH_CONNECTION"] = "10.0.0.2 1 10.0.0.1 22"
            self.env["THREADS_NOTIFI"] = str(NOTIFI)
            # Preserve Pi as notifi's parent for process identity checks.
            wrapper += 'exec "$THREADS_NOTIFI" "$@"\n'
        stub = self.root / "notifi"
        stub.write_text(wrapper)
        stub.chmod(0o700)
        self.server = ["tmux", "-f", "/dev/null", "-S", str(self.root / "socket")]
        self.addCleanup(subprocess.run, [*self.server, "-N", "kill-server"], env=self.env, capture_output=True)
        self.anchor = self.tmux("new-session", "-ds", "test", "-x", "150", "-y", "48", "-P", "-F", "#{pane_id}", "/bin/sh")
        if navigation:
            self.assertEqual(self.notifi("status"), "blocked")

    def notifi(self, *args):
        address = self.tmux("display-message", "-pt", self.anchor, "#{socket_path},#{pid},#{session_id}")
        env = self.env | {"TMUX": address.replace(",$", ","), "TMUX_PANE": self.anchor}
        return subprocess.run([NOTIFI, *args], cwd=self.root, env=env, check=True,
                              text=True, capture_output=True, timeout=5).stdout.strip()

    def jump_to_blocker(self, child):
        # Start away from the child even if losing the coordinator selected it.
        self.tmux("select-window", "-t", self.anchor)
        command = f"exec tmux -N -S '{self.root / 'socket'}' attach-session -t test"
        args = (["-q", "/dev/null", "/bin/sh", "-c", command] if sys.platform == "darwin"
                else ["-qfc", command, "/dev/null"])
        client = subprocess.Popen([SCRIPT, *args], cwd=self.root, env=self.env,
                                  stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(client.communicate)
        self.addCleanup(client.kill)
        self.wait("attached tmux client", lambda: self.tmux("list-clients", "-F", "#{pane_id}") == self.anchor)
        self.assertEqual(self.notifi("next", "--tmux"), "")
        self.assertEqual(self.tmux("list-clients", "-F", "#{pane_id} #{@notifi}"), f"{child} seen")

    def tmux(self, *args):
        result = subprocess.run([*self.server, *args], cwd=self.root, env=self.env,
                                text=True, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def panes(self):
        return set(self.tmux("list-panes", "-a", "-F", "#{pane_id}").splitlines()) - {self.anchor}

    def screen(self, pane):
        return self.tmux("capture-pane", "-pt", pane)

    def wait(self, description, predicate):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and " failure " not in self.events.read_text():
            if value := predicate():
                return value
            time.sleep(0.05)
        screens = "\n".join(f"{pane}:\n{self.screen(pane)}" for pane in self.panes())
        self.fail(f"Waiting for {description}:\n{self.events.read_text()}\n{screens}")

    def shows(self):
        events = []
        for line in self.events.read_text().splitlines():
            args = line.split()
            if args[1:2] == ["show"]:
                events.append((args[0], args[args.index("--event") + 1] if "--event" in args else "finished"))
        return events

    def open(self, *session):
        return self.tmux("new-window", "-t", "test:", "-c", self.parent, "-P", "-F", "#{pane_id}",
                         "pi", "--offline", "--agent-dir", self.agent, *session)

    def send(self, pane, text):
        self.tmux("send-keys", "-t", pane, text, "Enter")

    def start_coordinator(self, prompt, navigation=False, withdraw=False, wait_idle=True, **settings):
        (self.agent / "settings.json").write_text(json.dumps({
            "packages": [str(THREADS), str(THREADS.parent / "notifi")],
            "extensions": [str(THREADS / "test/tui-provider.ts"), "-builtin:mcp", "-builtin:llama.cpp"],
            "defaultProvider": "threads-test", "defaultModel": "mock", "retry": {"enabled": False},
            **settings,
        }))
        self.start_server(navigation)
        session_id = str(uuid4())
        parent = self.open("--session-id", session_id)
        self.wait("coordinator ready", lambda: f"{parent} register-pi" in self.events.read_text()
                  and "mock" in self.screen(parent))
        self.send(parent, prompt)
        if withdraw:
            self.wait("first request", lambda: "ready-to-queue" in self.events.read_text())
            self.tmux("send-keys", "-t", parent, "WITHDRAWN", "M-Enter")
            self.wait("queued follow-up", lambda: "Follow-up: WITHDRAWN" in self.screen(parent))
            self.tmux("send-keys", "-t", parent, "M-Up", "C-u")
            self.wait("withdrawn", lambda: "Restored 1 queued" in self.screen(parent))
            (self.root / "withdrawn").touch()
        if wait_idle:
            self.wait("idle coordinator", lambda: f"{parent} settled" in self.events.read_text())
        return parent, session_id

    def test_unavailable_ledger(self):
        ledger = self.agent / "threads.db"
        ledger.write_text("invalid database")
        ledger.chmod(0o600)
        (self.parent / "ordinary.txt").write_text("regular file")
        parent, _ = self.start_coordinator("ORDINARY_PI")
        self.wait("ordinary completion", lambda: "Ordinary tools work." in self.screen(parent))
        self.assertIn("Threads unavailable", self.screen(parent))
        self.assertEqual(ledger.read_text(), "invalid database")

    def test_approval(self):
        counter = self.parent / "counter.txt"
        counter.write_text("END\n")
        parent, session_id = self.start_coordinator("ONE_EDIT_PARENT", withdraw=True)
        child, = self.wait("permission window", lambda: self.panes() - {parent})
        self.wait("exact action consent", lambda: "Approve one counter edit?" in self.screen(child)
                  and (child, "attention") in self.shows())
        self.assertIn("counter.txt", self.screen(child))
        self.assertEqual(counter.read_text(), "END\n")
        # The saved coordinator still owns its transcript even while idle.
        transcript, = (self.agent / "sessions").rglob(f"*_{session_id}.jsonl")
        before = transcript.read_bytes()
        for mode, prompt in [("text", "OTHER_WRITER"), ("text", "/notifi off"), ("json", "/notifi off")]:
            with self.subTest(mode=mode, prompt=prompt):
                script = subprocess.run(["pi", "--offline", "--agent-dir", self.agent, "-p", "--mode", mode,
                                         "--session", transcript, prompt],
                                        cwd=self.parent, env=self.env, capture_output=True, text=True, timeout=8)
                self.assertNotEqual(script.returncode, 0)
                self.assertIn("require interactive Pi", script.stderr)
                self.assertEqual(transcript.read_bytes(), before)
        duplicate = self.open("--session", transcript)
        self.wait("duplicate writer rejected", lambda: duplicate not in self.panes())
        self.assertEqual(self.panes(), {child, parent})
        self.tmux("select-window", "-t", child)
        self.tmux("send-keys", "-t", child, "Enter")
        self.wait("permission report", lambda: "Only one edit." in self.screen(parent)
                  and (parent, "finished") in self.shows())
        self.assertEqual(counter.read_text(), "once\nEND\n")
        self.assertEqual(self.events.read_text().count(" call edit\n"), 2)
        self.assertEqual(self.shows(), [(child, "attention"), (parent, "finished")])
        self.assertEqual(self.panes(), {child, parent})

    def test_failed_truncation_recovery(self):
        parent, _ = self.start_coordinator("TRUNCATE_ROOT")
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("interruption reported", lambda: "Inspect the truncation." in self.screen(parent))
        # The short session has nothing to compact, but recovery still omits
        # the failed attempt. Its projected predecessor was a successful tool.
        entries = [json.loads(line) for path in (self.agent / "sessions").rglob("*.jsonl")
                   for line in path.read_text().splitlines()]
        failed, = [e["id"] for e in entries if e.get("message", {}).get("stopReason") == "length"]
        self.assertTrue(any(e["type"] == "context_edit" and e["targetId"] == failed and e["replacement"] is None
                            for e in entries))
        self.assertEqual(self.panes(), {child, parent})
        self.assertIn((child, "error"), self.shows())
        self.assertNotIn((parent, "finished"), self.shows())

    def test_takeover(self):
        (self.parent / "inspection.txt").write_text("verified\n")
        parent, session = self.start_coordinator("TRUNCATE_ROOT TAKE_OVER")
        self.wait("explicit recovery", lambda: (parent, "finished") in self.shows()
                  and "Coordinator verified the result." in self.screen(parent))
        self.wait("retired worker exits", lambda: self.panes() == {parent})
        events = self.events.read_text()
        self.assertEqual(events.count(" call thread_takeover"), 1, events)
        self.assertEqual(events.count(" call thread_complete"), 1, events)
        self.assertEqual(self.shows().count((parent, "finished")), 1)
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        entries = [json.loads(line) for line in transcript.read_text().splitlines()]
        self.assertEqual(sum(e.get("customType") == "thread-unresolved" for e in entries), 1)
        self.assertEqual(sum(e.get("customType") == "thread-mail" for e in entries), 1)

    def test_dead_child(self):
        parent, _ = self.start_coordinator("ONE_EDIT_PARENT dead child")
        child, = self.wait("permission window", lambda: self.panes() - {parent})
        self.wait("human question", lambda: (child, "attention") in self.shows())
        pid = int(self.tmux("display-message", "-pt", child, "#{pane_pid}"))
        self.assertIn(f" {pid}\n", self.events.read_text())
        os.kill(pid, signal.SIGKILL)
        self.wait("coordinator needs intervention", lambda: (parent, "error") in self.shows())
        self.assertEqual(self.panes(), {parent})
        self.assertEqual(self.events.read_text().count(f"{parent} settled"), 2)
        self.assertNotIn((parent, "finished"), self.shows())

    def test_scope_and_pause(self):
        prompt = "Don't run native tests for this effort."
        parent, session_id = self.start_coordinator(prompt, prompts=[str(THREADS.parents[1] / "prompts/go.md")])
        self.send(parent, "PRIVATE_CONTEXT irrelevant to the handoff")
        self.wait("investigation", lambda: self.events.read_text().count(f"{parent} settled") == 2)
        self.send(parent, "/reload")
        self.wait("reloaded evidence", lambda: f"{parent} reload {session_id}" in self.events.read_text()
                  and "Reloaded keybindings" in self.screen(parent))
        self.send(parent, "/go BEGIN_SCOPE")
        self.wait("paused before dispatch", lambda: "No new starts." in self.screen(parent)
                  and "starts paused" in self.screen(parent))
        self.send(parent, "/threads pick")
        self.wait("picker", lambda: "Thread assignments" in self.screen(parent))
        self.tmux("send-keys", "-t", parent, "Enter")
        self.wait("actions", lambda: "pause tree" in self.screen(parent))
        self.tmux("send-keys", "-t", parent, "Enter")
        self.wait("inspect", lambda: "Earlier interactive input" in self.screen(parent))
        self.assertEqual(self.panes(), {parent})
        transcript, = (self.agent / "sessions").rglob(f"*_{session_id}.jsonl")
        self.send(parent, "/quit")
        self.wait("closed while parked", lambda: not self.panes())
        parent = self.open("--session", transcript)
        self.wait("reopened and still paused", lambda: "starts paused" in self.screen(parent))
        self.send(parent, "RESUME_SCOPE")
        self.wait("resume prompt", lambda: "Allow new starts" in self.screen(parent))
        self.tmux("send-keys", "-t", parent, "Escape")
        self.wait("declined", lambda: "Still paused." in self.screen(parent))
        self.assertEqual(self.panes(), {parent})
        self.send(parent, "TRY_AGAIN")
        self.wait("second prompt", lambda: "Allow new starts" in self.screen(parent)
                  and self.events.read_text().count(f"{parent} confirm") == 2)
        self.tmux("send-keys", "-t", parent, "Enter")
        self.wait("drained", lambda: "Reviewed after pause." in self.screen(parent) and self.panes() == {parent})
        self.send(parent, "NEW_ASSIGNMENT")
        self.wait("separate assignment", lambda: "Fresh scope verified." in self.screen(parent))
        self.assertEqual(self.events.read_text().count(" call thread_complete"), 2)

    def test_contended_settlement(self):
        changes = self.parent / "changes.txt"
        changes.write_text("END\n")
        parent, _ = self.start_coordinator("LEDGER_ROOT")
        child, = self.wait("editor", lambda: self.panes() - {parent})
        self.wait("staged report", lambda: f"{child} staged-edit" in self.events.read_text())
        # Hold a real writer in a separate process past the original timeout,
        # after the external edit and through the model's final response.
        db = sqlite3.connect(self.agent / "threads.db")
        self.addCleanup(db.close)
        with db:
            db.execute("BEGIN IMMEDIATE")
            (self.root / "allow-answer").touch()
            self.wait("final reply", lambda: f"{child} reply Edited once." in self.events.read_text())
            time.sleep(1.1)
            self.assertNotIn(f"{child} settled", self.events.read_text())
        self.wait("review and cleanup", lambda: self.panes() == {parent} and (parent, "finished") in self.shows()
                  and "Reviewed once." in self.screen(parent))
        self.assertEqual(changes.read_text(), "once\nEND\n")
        self.assertEqual(self.events.read_text().count(f"{child} call edit\n"), 1)
        self.assertEqual(self.shows(), [(parent, "finished")])
        self.assertEqual(db.execute("SELECT state FROM assignments").fetchall(), [("completed",)] * 2)
        self.assertEqual(db.execute("SELECT kind, handled FROM messages ORDER BY rowid").fetchall(),
                         [("brief", 1), ("report", 1)])

    def test_busy_dispatch(self):
        parent, _ = self.start_coordinator("DISPATCH_ROOT", threads={"capacity": 1}, wait_idle=False)
        self.wait("coordinator executing", lambda: f"{parent} busy-coordinator" in self.events.read_text())
        # The provider is blocked on its first run until *both* children settle.
        self.wait("slot refilled", lambda: self.events.read_text().count(" settled\n") == 2
                  and self.panes() == {parent})
        self.assertNotIn(f"{parent} settled", self.events.read_text())
        (self.root / "allow-answer").touch()
        self.wait("both reports reviewed", lambda: "Both reports reviewed." in self.screen(parent)
                  and (parent, "finished") in self.shows())
        self.assertEqual(self.events.read_text().count(f"{parent} settled"), 1)
        self.assertEqual(self.shows(), [(parent, "finished")])

    def test_busy_inbox(self):
        parent, session_id = self.start_coordinator("INBOX_ROOT")
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("child prompt", lambda: "Child result?" in self.screen(child))
        self.send(parent, "CHECK_INBOX")
        self.wait("busy parent", lambda: "Ready to finish?" in self.screen(parent))
        label = uuid4().hex[:10]
        self.send(child, f"result={label}")
        self.wait("child report during tool", lambda: f"{child} settled" in self.events.read_text()
                  and "5 unread" in self.screen(parent))  # four updates and report; intervention is passive
        self.send(parent, "yes")
        self.wait("review before finish", lambda: f"Finished with {label}." in self.screen(parent)
                  and (parent, "finished") in self.shows()
                  and self.events.read_text().count(f"{parent} settled") >= 2)
        events = self.events.read_text()
        self.assertEqual(events.count(f"{parent} settled"), 2, events)
        self.assertEqual(self.shows().count((parent, "finished")), 1)
        transcript, = (self.agent / "sessions").rglob(f"*_{session_id}.jsonl")
        entries = [json.loads(line) for line in transcript.read_text().splitlines()]
        updates, report = [e["content"] for e in entries if e.get("customType") == "thread-mail"]
        self.assertIn("Evidence 3", updates)
        self.assertIn(label, report)
        self.assertNotIn("cancelled:", updates + report)
        self.assertEqual(events.count(f"{parent} reply Waiting for remaining evidence."), 1, events)

    def test_nested(self):
        label = uuid4().hex[:10]
        parent, _ = self.start_coordinator(f"NESTED_ROOT:{label}", threads={"capacity": 1})
        final = f"Nested accepted:{label}"
        self.wait("nested reports", lambda: final in self.screen(parent) and (parent, "finished") in self.shows())
        self.wait("untouched descendants auto-close", lambda: self.panes() == {parent})
        self.send(parent, "/quit")
        self.wait("clean exit", lambda: not self.panes())
        events = self.events.read_text()
        self.assertEqual(self.shows(), [(parent, "finished")])
        self.assertLess(events.index(f"{parent} reply {final}"), events.index(f"{parent} show "))
        self.assertEqual(events.count(" reply Nested accepted"), 1, events)
        self.assertNotIn(" input\n", events)
        lines = [line.split() for line in events.splitlines()]
        panes = [line[0] for line in lines if line[1] == "register-pi"]
        self.assertEqual(len(panes), 3, events)
        self.assertEqual(len(set(panes)), 3, events)
        _, lead, leaf = panes
        self.assertEqual([(line[0], line[2]) for line in lines if line[1] == "call"], [
            (parent, "thread_create"), (lead, "thread_create"), (leaf, "thread_block"),
            (lead, "thread_send"), (leaf, "thread_complete"), (lead, "thread_complete"),
        ], events)

    def test_kill(self):
        self.run_case("kill")

    @unittest.skipUnless(NOTIFI.is_file(), "no prebuilt scripts/notifi/target/release/notifi")
    @unittest.skipUnless(SCRIPT, "script required for an attached tmux client")
    def test_notifi_navigation(self):
        self.run_case("kill", navigation=True)

    def test_quit(self):
        self.run_case("quit")

    def test_reload_and_handoff(self):
        self.run_case("reload")

    def run_case(self, action, navigation=False):
        prompt = "Choose a label and review it. Edit decisions.txt in both steps."
        parent, session_id = self.start_coordinator(prompt + (" Request handoff." if action == "reload" else ""), navigation)
        transcript, = (self.agent / "sessions").rglob(f"*_{session_id}.jsonl")
        child, = self.wait("second window", lambda: self.panes() - {parent})
        self.wait("child project trust", lambda: "Trust project folder?" in self.screen(child))
        self.assertIn(str(self.child), self.screen(child))
        self.assertEqual(self.tmux("display-message", "-pt", child, "#{session_name} #{session_attached}"), "_pi_threads 0")
        self.assertEqual(self.tmux("display-message", "-pt", parent, "#{window_active}"), "1")
        self.assertNotIn(f"{child} startup", self.events.read_text())
        self.tmux("send-keys", "-t", child, "Enter")  # Trust only this disposable checkout.
        self.wait("human blocker", lambda: f"{child} input" in self.events.read_text()
                  and "Which fixture label?" in self.screen(child) and (child, "attention") in self.shows())
        self.assertEqual(self.shows(), [(child, "attention")])
        if navigation:
            self.wait("pending child", lambda: self.tmux("display-message", "-pt", child, "#{@notifi}") == "pending")
            self.assertEqual(self.tmux("display-message", "-pt", parent, "#{@notifi}"), "")
            path, = (self.root / "run/notifi").glob("*.json")
            record = json.loads(path.read_text())
            self.assertEqual((record["pane"], record["event"]), (child, "attention"))
            self.assertTrue({"toast", "banner"}.isdisjoint(record))

        if action == "kill":
            pid = int(self.tmux("display-message", "-pt", parent, "#{pane_pid}"))
            self.assertIn(f"{parent} startup {session_id} {pid}\n", self.events.read_text())
            os.kill(pid, signal.SIGKILL)  # No shutdown handlers.
        else:
            self.send(parent, f"/{action}")
        if action == "reload":
            self.wait("coordinator reload", lambda: f"{parent} reload {session_id}" in self.events.read_text()
                      and "Reloaded keybindings" in self.screen(parent))
        else:
            self.wait("parent offline", lambda: self.panes() == {child})

        pane, _ = self.shows()[0]
        if navigation:
            self.jump_to_blocker(pane)
        else:
            self.tmux("select-window", "-t", pane)
        label = uuid4().hex[:10]
        self.send(pane, f"label={label} private-reply")
        self.wait("touched child settled", lambda: f"{child} settled" in self.events.read_text())
        if action != "reload":
            self.assertEqual(self.panes(), {child})
            self.assertEqual(self.decisions.read_text(), f"Selected:{label}\nEND\n")
            parent = self.open("--session", transcript)  # No prompt to remind it to continue.
        final = "Review accepted after refresh." if action == "reload" else "Review accepted."
        self.wait("adaptive follow-on result", lambda: final in self.screen(parent) and (parent, "finished") in self.shows())
        self.wait("untouched reviewer auto-close", lambda: self.panes() == {child, parent})
        self.assertIn("Child work settled.", self.screen(child))
        self.assertEqual(self.decisions.read_text(), f"Selected:{label}\nChecked:{label}\nEND\n")
        # Drain the adapter before checking the entire history of stops.
        for pane in (child, parent):
            self.send(pane, "/quit")
        self.wait("clean exits", lambda: not self.panes())
        if navigation:
            self.assertEqual(list((self.root / "run/notifi").glob("*.json")), [])
        self.assertEqual(self.shows(), [(child, "attention"), (parent, "finished")])
        events = self.events.read_text()
        self.assertEqual(events.count(" register-pi"), 4, events)
        self.assertEqual(events.count(" reply Review accepted"), 1, events)
        self.assertLess(events.index(f"{parent} reply {final}"), events.index(f"{parent} show "))

        history = transcript.read_text()
        self.assertNotIn("private-reply", history)
        entries = [json.loads(line) for line in history.splitlines()]
        self.assertEqual(entries[0]["id"], session_id)
        creates = [e["message"]["details"] for e in entries if e.get("message", {}).get("toolName") == "thread_create"]
        self.assertEqual(len(creates), 2)
        self.assertNotEqual(creates[0]["thread"], creates[1]["thread"])
        reports = [json.dumps(e["content"]) for e in entries if e["type"] == "custom_message"]
        for result, name, summary in zip(creates, ["chooser", "reviewer"], ["Selected", "Checked"]):
            self.assertEqual(sum(r.count(f"{summary}:{label}") for r in reports), 1, reports)
            report = next(r for r in reports if f"{summary}:{label}" in r)
            self.assertIn(result["id"], report)
            self.assertTrue(result["thread"] in report or name in report, report)
            self.assertIn(f" startup {result['thread']} ", events)
        if action == "reload":
            compaction, = [e for e in entries if e["type"] == "compaction"]
            self.assertIn("REFRESHED_CONTEXT", compaction["summary"])
            self.assertEqual(compaction["firstKeptEntryId"], compaction["id"])
            self.assertIn("OLD_CONTEXT", history)


if __name__ == "__main__":
    unittest.main(verbosity=2)
