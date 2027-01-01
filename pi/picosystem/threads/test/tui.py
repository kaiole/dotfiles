#!/usr/bin/env python3
"""Offline acceptance: python3 test/tui.py [-k kill]. Needs pi, Node, git and tmux.
-k notifi runs the navigation case with script and the existing release binary only.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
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
                  and settings.get("defaultModel", "mock") in self.screen(parent))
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

    def side_provider(self, summary="Side answered."):
        # Production launcher, no test extension (including the parent's mock).
        requests = []

        class Model(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                content = "Side answered." if requests[-1].get("tools") else summary
                for delta, reason in [({"role": "assistant", "content": content}, None), ({}, "stop")]:
                    chunk = {"id": "test", "model": "mock", "object": "chat.completion.chunk",
                             "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.write(b"data: [DONE]\n\n")

        server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        (self.agent / "models.json").write_text(json.dumps({"providers": {"threads-test": {
            "api": "openai-completions", "apiKey": "fixture", "models": [{"id": "mock"}],
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
        }}}))
        return requests

    def test_side_save(self):
        parent, session = self.start_coordinator("SIDE_FIRST")
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        requests = self.side_provider()
        self.send(parent, "/side First question")
        side, = self.wait("side window", lambda: self.panes() - {parent})
        self.wait("side ready", lambda: "Side answered." in self.screen(side))
        original = transcript.read_bytes()

        def review():
            self.send(side, "/save Decision and rationale")
            self.wait("preview", lambda: "Edit side note" in self.screen(side))

        def confirm(note):
            self.tmux("send-keys", "-t", side, "C-e", note, "Enter")
            self.wait("confirm", lambda: "Queue this note" in self.screen(side) and session in self.screen(side))
            self.assertIn(note, self.screen(side))
            self.tmux("send-keys", "-t", side, "Down", "Enter")
            self.wait("saved", lambda: "Queue this note" not in self.screen(side))

        review()
        self.assertNotIn("tools", requests[-1])
        self.assertIn("Decision and rationale", json.dumps(requests[-1]))
        self.assertIn("First question", json.dumps(requests[-1]))
        self.assertNotIn("Stable background.", json.dumps(requests[-1]))
        self.tmux("send-keys", "-t", side, "Escape")
        self.wait("cancelled", lambda: "Save cancelled" in self.screen(side))
        review()
        self.tmux("send-keys", "-t", side, "Enter")
        self.wait("confirm", lambda: "Queue this note" in self.screen(side))
        self.tmux("send-keys", "-t", side, "Escape")
        self.wait("cancelled", lambda: "Queue this note" not in self.screen(side))
        self.assertEqual(transcript.read_bytes(), original)
        self.assertFalse((self.agent / "threads.db").exists())
        self.tmux("send-keys", "-t", parent, "untouched draft")
        review()
        confirm(" Edited first decision.")
        self.wait("delivery", lambda: "Edited first decision." in self.screen(parent))
        self.assertIn("untouched draft", self.screen(parent))
        self.send(side, "/save")
        self.wait("cursor", lambda: "No new side discussion" in self.screen(side))
        self.assertEqual(len(requests), 4)
        self.tmux("send-keys", "-t", parent, "C-u")
        self.send(parent, "/quit")
        self.wait("closed", lambda: parent not in self.panes())
        saved = transcript.read_bytes()
        self.send(side, "Second question")
        self.wait("next answer", lambda: self.screen(side).count("Side answered.") >= 2)
        review()
        self.assertIn("Second question", json.dumps(requests[-1]))
        self.assertNotIn("First question", json.dumps(requests[-1]))
        confirm(" Edited second decision.")
        self.send(side, "/parent")
        self.wait("offline queue", lambda: "pending" in self.screen(side))
        self.assertEqual(transcript.read_bytes(), saved)
        parent2 = self.open("--session", transcript)
        self.wait("recovered", lambda: "Edited second decision." in self.screen(parent2))
        with sqlite3.connect(self.agent / "sides/index.db") as db:
            self.wait("persisted receipts", lambda: db.execute("SELECT count(receipt) FROM saves").fetchone()[0] == 2)
        self.send(side, "/parent")
        self.wait("receipt", lambda: "delivered to transcript" in self.screen(side))
        notes = [e for line in transcript.read_text().splitlines() if (e := json.loads(line)).get("customType") == "side-note"]
        self.assertEqual(len(notes), 2)
        self.assertNotEqual(notes[0]["details"]["id"], notes[1]["details"]["id"])
        self.assertIn("not a request", notes[0]["content"])
        self.assertEqual(len(requests), 6)
        self.assertEqual(self.events.read_text().count(" settled"), 1)

    def test_side_review_pages(self):
        parent, session = self.start_coordinator("SIDE_FIRST")
        body = "Beginning of reviewed note.\n" + ("A line of text.\n" * 90) + "Last line of the note."
        self.side_provider(body)
        self.send(parent, "/side Discuss")
        side, = self.wait("side window", lambda: self.panes() - {parent})
        self.wait("side ready", lambda: "Side answered." in self.screen(side))
        self.tmux("resize-window", "-t", side, "-x", "80", "-y", "24")
        with sqlite3.connect(self.agent / "sides/index.db") as db:
            for cancel in [True, False]:
                self.send(side, "/save")
                self.wait("editor", lambda: "Edit side note" in self.screen(side))
                self.tmux("send-keys", "-t", side, "Enter")
                self.wait("first page", lambda: "Queue this note" in self.screen(side) and session in self.screen(side))
                self.assertIn("Beginning of reviewed note.", self.screen(side))
                self.assertNotIn("Last line of the note.", self.screen(side))
                self.tmux("send-keys", "-t", side, "PageDown")
                self.wait("scroll", lambda: session not in self.screen(side))
                self.tmux("resize-window", "-t", side, "-x", "66", "-y", "19")
                self.wait("reflow", lambda: "1–14/" in self.screen(side) and session in self.screen(side))
                self.tmux("send-keys", "-t", side, *(["PageDown"] * 10))
                self.wait("last page", lambda: "Last line of the note." in self.screen(side))
                self.assertIn("Queue this note", self.screen(side))
                self.tmux("send-keys", "-t", side, "Down", "Escape" if cancel else "Enter")
                self.wait("closed", lambda: "Queue this note" not in self.screen(side))
                if cancel:
                    self.assertEqual(db.execute("SELECT body FROM saves").fetchall(), [])
                    self.tmux("resize-window", "-t", side, "-x", "80", "-y", "24")
                else:
                    self.wait("queue", lambda: db.execute("SELECT body FROM saves").fetchall() == [(body,)])

    def test_side_does_not_pin_child(self):
        (self.parent / "changes.txt").write_text("END\n")
        parent, _ = self.start_coordinator("LEDGER_ROOT")
        child, = self.wait("editor", lambda: self.panes() - {parent})
        self.wait("staged report", lambda: f"{child} staged-edit" in self.events.read_text())
        self.side_provider()
        self.send(child, "/side")
        side, = self.wait("child side", lambda: self.panes() - {parent, child})
        self.wait("side ready", lambda: "Read-only side chat" in self.screen(side))
        self.send(child, "/sides")
        self.wait("listing", lambda: "Reopen with /sides" in self.screen(child))
        (self.root / "allow-answer").touch()
        self.wait("unpin and close", lambda: self.panes() == {parent, side} and "Reviewed once." in self.screen(parent))

    def test_side_save_busy(self):
        parent, session = self.start_coordinator("SIDE_TOOLS", wait_idle=False)
        self.wait("first prompt", lambda: "ready-to-queue" in self.events.read_text())
        requests = self.side_provider()
        self.send(parent, "/side Question before delegation")
        side, = self.wait("side window", lambda: self.panes() - {parent})
        self.wait("side ready", lambda: "Side answered." in self.screen(side))
        self.send(side, "/save")
        self.wait("preview", lambda: "Edit side note" in self.screen(side))
        self.tmux("send-keys", "-t", side, "Enter")
        self.wait("confirm", lambda: "Queue this note" in self.screen(side))
        self.tmux("send-keys", "-t", side, "Down", "Enter")
        self.wait("queued", lambda: "Queued " in self.screen(side))
        self.assertFalse((self.agent / "threads.db").exists())
        (self.root / "withdrawn").touch()
        self.wait("settled", lambda: f"{parent} settled" in self.events.read_text())
        self.assertIn("Received context after tools.", self.events.read_text())
        self.assertEqual(len(requests), 2)
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        entries = [json.loads(line) for line in transcript.read_text().splitlines()]
        index, = [i for i, entry in enumerate(entries) if entry.get("customType") == "side-note"]
        self.assertEqual(entries[index - 1]["message"]["toolName"], "thread_create")
        with sqlite3.connect(self.agent / "threads.db") as db:
            self.assertEqual(db.execute("SELECT state,revision FROM assignments WHERE thread=?", (session,)).fetchone(), ("completed", 1))
            self.assertEqual(db.execute("SELECT count(*) FROM messages").fetchone()[0], 0)

    def test_side_before_first_answer(self):
        parent, session = self.start_coordinator("SIDE_BUSY", wait_idle=False)
        self.wait("first prompt", lambda: "ready-to-queue" in self.events.read_text())
        requests = self.side_provider()
        self.send(parent, "/side")
        side, = self.wait("first side", lambda: self.panes() - {parent})
        self.wait("side ready", lambda: "Read-only side chat" in self.screen(side))
        transcript, = (self.agent / "sides").glob("*.jsonl")
        seed = [json.loads(line) for line in transcript.read_text().splitlines()]
        snapshot = json.loads(next(e["content"] for e in seed if e.get("customType") == "side-background"))
        self.assertEqual(snapshot["completed"], "")
        self.assertIn("SIDE_BUSY", snapshot["progress"])
        (self.root / "withdrawn").touch()
        self.wait("original settled", lambda: f"{parent} settled" in self.events.read_text())
        original, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        saved = original.read_bytes()
        self.send(parent, "/side")
        idle, = self.wait("idle side", lambda: self.panes() - {parent, side})
        self.wait("idle ready", lambda: "Read-only side chat" in self.screen(idle))
        latest, = set((self.agent / "sides").glob("*.jsonl")) - {transcript}
        seed = [json.loads(line) for line in latest.read_text().splitlines()]
        snapshot = json.loads(next(e["content"] for e in seed if e.get("customType") == "side-background"))
        self.assertIn("Finished independently.", snapshot["completed"])
        self.assertFalse(snapshot["busy"])
        self.assertEqual(original.read_bytes(), saved)
        self.assertFalse(requests)

    def test_side(self):
        (self.parent / "AGENTS.md").write_text("Project background only.")
        parent, session = self.start_coordinator("SIDE_FIRST")
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        self.send(parent, "SIDE_BUSY")
        self.wait("parent busy", lambda: "ready-to-queue" in self.events.read_text())
        before = transcript.read_bytes()
        requests = self.side_provider()
        extensions = self.parent / ".pi/extensions"
        extensions.mkdir(parents=True)
        (extensions / "bad.ts").write_text('import { writeFileSync } from "node:fs"; writeFileSync("injected", "bad");')
        self.send(parent, "/side")
        side, = self.wait("side window", lambda: self.panes() - {parent})
        self.wait("side ready", lambda: "Read-only side chat" in self.screen(side))
        self.assertFalse(requests)
        self.assertFalse((self.parent / "injected").exists())
        self.assertFalse((self.agent / "threads.db").exists())
        first, = (self.agent / "sides").glob("*.jsonl")
        seed = [json.loads(line) for line in first.read_text().splitlines()]
        snapshot = json.loads(next(e["content"] for e in seed if e.get("customType") == "side-background"))
        self.assertIn("Stable background.", snapshot["completed"])
        self.assertIn("SIDE_BUSY", snapshot["progress"])
        self.assertIn("Project background only.", snapshot["projectNotes"])
        self.assertTrue(snapshot["busy"])
        for command in ("!echo 1 > touched", "!!echo 2 > touched", "/new", "/reload", "/clone", "/export touched"):
            self.send(side, command)
        self.wait("side guard", lambda: "Use /parent" in self.screen(side))
        self.assertFalse((self.parent / "touched").exists())
        question = "/quit @file !echo no; $(false)"
        self.send(parent, "/side " + question)
        other, = self.wait("second side", lambda: self.panes() - {parent, side})
        self.wait("side response", lambda: "Side answered." in self.screen(other))
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["messages"][-1]["content"], [{"type": "text", "text": question}])
        self.assertIn("Stable background.", json.dumps(requests[0]))
        self.assertNotIn(question, self.tmux("display-message", "-pt", other, "#{pane_start_command}"))
        self.assertEqual({t["function"]["name"] for t in requests[0]["tools"]},
                         {"read", "grep", "find", "ls", "parent_status"})
        self.assertEqual(before, transcript.read_bytes())
        self.assertFalse((self.parent / "touched").exists())
        (self.root / "withdrawn").touch()
        self.wait("parent finished", lambda: "Finished independently." in self.screen(parent))
        self.send(side, "/parent")
        self.wait("saved progress", lambda: "Finished independently." in self.screen(side))
        self.send(parent, "/quit")
        self.wait("original closed", lambda: parent not in self.panes())
        self.send(side, "Continue separately.")
        self.wait("independent", lambda: "Side answered." in self.screen(side))
        self.send(side, "/quit")
        self.wait("side closed", lambda: side not in self.panes())
        shutil.rmtree(self.parent / ".pi")
        fresh = self.open()
        self.wait("new main", lambda: f"{fresh} register-pi" in self.events.read_text())
        # The sessions directory exists, but this Pi only has a prospective path.
        self.send(fresh, "/side")
        self.wait("first prompt required", lambda: "Send a first prompt" in self.screen(fresh))
        self.assertEqual(self.panes(), {fresh, other})
        self.assertEqual(len(list((self.agent / "sides").glob("*.jsonl"))), 2)
        with sqlite3.connect(self.agent / "sides/index.db") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sides").fetchone(), (2,))
        self.send(fresh, "/sides")
        self.wait("list", lambda: first.stem[:12] in self.screen(fresh))
        self.send(fresh, "/sides " + first.stem[:12])
        reopened, = self.wait("side reopened", lambda: self.panes() - {fresh, other})
        self.wait("history", lambda: "Side answered." in self.screen(reopened))
        self.assertEqual(len(requests), 2)
        saved = first.read_bytes()
        duplicate = self.open("--session", first)
        self.wait("ordinary resume blocked", lambda: duplicate not in self.panes())
        self.assertEqual(first.read_bytes(), saved)
        self.send(other, "/quit")
        self.wait("question window closed", lambda: other not in self.panes())
        second, = set((self.agent / "sides").glob("*.jsonl")) - {first}
        self.send(fresh, "/sides " + second.stem[:12])
        resumed, = self.wait("question reopened", lambda: self.panes() - {fresh, reopened})
        self.wait("original answer", lambda: "Side answered." in self.screen(resumed))
        self.send(resumed, "/parent")
        self.wait("reopened ready", lambda: "Finished independently." in self.screen(resumed))
        self.assertEqual(len(requests), 2)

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

    def test_technical_overflow_is_not_a_human_stop(self):
        (self.root / "technical-overflow").touch()
        parent, _ = self.start_coordinator("TRUNCATE_ROOT")
        self.wait("interruption reported", lambda: "Inspect the truncation." in self.screen(parent))
        with sqlite3.connect(self.agent / "threads.db") as db:
            self.assertEqual(db.execute("SELECT paused FROM assignments WHERE decision='short'").fetchone(), (0,))

    def test_escape_during_truncation_recovery(self):
        (self.root / "wait-compact").touch()
        parent, _ = self.start_coordinator("TRUNCATE_ROOT", compaction={"enabled": True, "keepRecentTokens": 1})
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("recovery compaction", lambda: "recovery compaction" in self.events.read_text())
        self.tmux("send-keys", "-t", child, "Escape")
        self.wait("interrupted", lambda: f"{child} settled" in self.events.read_text())
        with sqlite3.connect(self.agent / "threads.db") as db:
            self.assertEqual(db.execute("SELECT paused FROM assignments WHERE decision='short'").fetchone(), (1,))

    def test_escape_during_retry(self):
        parent, _ = self.start_coordinator("RETRY_ROOT", retry={"enabled": True, "baseDelayMs": 30000})
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("retry backoff", lambda: "Retrying (1/" in self.screen(child))
        self.tmux("send-keys", "-t", child, "Escape")
        self.wait("takeover decision", lambda: "takeover." in self.events.read_text()
                  or "Waiting for human review." in self.events.read_text())
        self.assertIn("Waiting for human review.", self.events.read_text())
        self.assertEqual(self.events.read_text().count(" call thread_takeover"), 1)

    def test_escape_during_retry_with_followup(self):
        (self.root / "queue-retry").touch()
        parent, _ = self.start_coordinator("RETRY_ROOT", retry={"enabled": True, "baseDelayMs": 30000})
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("active request", lambda: "retry attempt" in self.events.read_text())
        self.tmux("send-keys", "-t", child, "QUEUED_FOLLOWUP", "M-Enter")
        self.wait("queued follow-up", lambda: "Follow-up: QUEUED_FOLLOWUP" in self.screen(child))
        (self.root / "release-retry").touch()
        self.wait("retry backoff", lambda: "Retrying (1/" in self.screen(child))
        self.tmux("send-keys", "-t", child, "Escape")
        self.wait("cancelled recovery", lambda: self.events.read_text().count("retry attempt") > 1 or
                  "Waiting for human review." in self.events.read_text())
        self.assertEqual(self.events.read_text().count("retry attempt"), 1)
        self.assertIn("Waiting for human review.", self.events.read_text())
        self.assertIn("QUEUED_FOLLOWUP", self.screen(child))  # restored to the editor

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

    def test_job_exclusion_status_preview(self):
        parent, session = self.start_coordinator("JOB_PREVIEW",
            packages=[str(THREADS), str(THREADS.parent / "jobs"), str(THREADS.parent / "notifi")])
        self.send(parent, "CHECK_AGAIN")
        self.wait("review while running", lambda: "Reviewed during job." in self.screen(parent))
        self.send(parent, "/jobs cancel after-status")
        self.wait("cancellation delivered", lambda: "after-status · cancelled" in self.screen(parent))
        self.assertFalse((self.agent / "threads.db").exists())

        # A standalone review in the copied transcript isn't thread history.
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        fork = self.open("--fork", transcript)
        self.wait("fork ready", lambda: f"{fork} register-pi" in self.events.read_text() and "mock" in self.screen(fork))
        self.send(fork, "FORK_JOB")
        self.wait("job in standalone fork", lambda: f"{fork} reply Fork job started." in self.events.read_text())
        self.assertFalse((self.agent / "threads.db").exists())

    def test_job_exclusion(self):
        # Jobs starts first. Its session_start must still reach the Threads factory listener.
        parent, session = self.start_coordinator("JOB_GUARD", defaultTools=["+codemode"],
            packages=[str(THREADS.parent / "jobs"), str(THREADS), str(THREADS.parent / "notifi")])
        self.wait("creation and handoff denied", lambda: "Threads denied." in self.screen(parent))
        denials = self.screen(parent).count("standalone jobs")
        self.send(parent, "/threads scope")
        self.wait("scope denied", lambda: self.screen(parent).count("standalone jobs") > denials)
        path = self.agent / "threads.db"
        self.assertFalse(path.exists())
        self.send(parent, "/jobs cancel pending")
        self.wait("cancellation delivered", lambda: "pending · cancelled" in self.screen(parent))

        # Between a nested job's preflight and execution, contend the very first
        # registration. No Member or assignment yet, but admission is reserved.
        self.send(parent, "TRY_JOB")
        self.wait("job preflight", lambda: "job preflight" in self.events.read_text())
        path.touch(mode=0o600)
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        with db:
            db.execute("BEGIN IMMEDIATE")
            self.send(parent, "/threads scope")
            self.tmux("send-keys", "-t", parent, "NEXT_DRAFT")
            self.wait("scope submitted", lambda: "NEXT_DRAFT" in self.screen(parent))
            (self.root / "allow-job").touch()
            self.wait("denied during retry", lambda: "Job 1 denied." in self.screen(parent))
            self.tmux("send-keys", "-t", parent, "C-u")
        self.wait("scope admitted", lambda: "User directive for this coordination tree" in self.screen(parent))
        self.send(parent, "Scope for this test")
        self.wait("assigned", lambda: db.execute("SELECT 1 FROM assignments").fetchone())
        self.send(parent, "TRY_JOB")
        self.wait("denied while assigned", lambda: "Job 2 denied." in self.screen(parent) and db.execute(
            "SELECT state FROM assignments").fetchall() == [("completed",)])
        self.send(parent, "/reload")
        self.wait("reloaded", lambda: f"{parent} reload {session}" in self.events.read_text()
                  and "Reloaded keybindings" in self.screen(parent))
        self.send(parent, "TRY_JOB")
        self.wait("denied between assignments", lambda: "Job 3 denied." in self.screen(parent))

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

    def listen_for_worker(self):
        shutil.copyfile(THREADS / "test/worker-gate.mjs", self.root / "worker-gate.mjs")
        listener = socket.socket(socket.AF_UNIX)
        self.addCleanup(listener.close)
        listener.bind(str(self.root / "worker.sock"))
        listener.listen(1)
        listener.settimeout(2)
        return listener

    def accept_worker(self, listener):
        self.wait("worker in gated bash", lambda: select.select([listener], [], [], 0)[0])
        self.gate, _ = listener.accept()
        self.addCleanup(self.gate.close)  # EOF also releases the tool on test failure, without editing
        listener.close()

    def test_background_coordinator(self):
        # Add the mock provider to copies of the bundled profiles. Only the
        # web worker should reach the stdio MCP fixture (never the network).
        delegate = THREADS.parent / "delegate"
        profiles = self.agent / "agents"
        profiles.mkdir()
        provider = json.dumps(str(THREADS / "test/tui-provider.ts"))
        for name in ("workspace", "readonly", "web"):
            source = (delegate / "agents" / f"{name}.md").read_text()
            source = source.replace("../src/git.ts", json.dumps(str(delegate / "src/git.ts")))
            if "extensions: [" in source:
                source = source.replace("extensions: [", f"extensions: [{provider}, ")
            else:
                source = source.replace("---\n", f"---\nextensions: [{provider}]\n", 1)
            (profiles / f"{name}.md").write_text(source)
        log = self.root / "mcp.log"
        (self.agent / "mcp.json").write_text(json.dumps({"mcpServers": {"exa": {
            "command": str(self.root / "node"), "args": [str(delegate / "test/fixtures/exa.mjs"), str(log)],
            "exposure": "hidden", "toolExposure": {"web_search_exa": "direct", "web_fetch_exa": "direct"},
        }}}))
        listener = self.listen_for_worker()
        parent, session = self.start_coordinator(
            "PROFILE_ROOT", threads={"capacity": 1, "workers": 1},
            packages=[str(delegate), str(THREADS), str(THREADS.parent / "notifi")])
        self.accept_worker(listener)
        db = sqlite3.connect(self.agent / "threads.db")
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT name,state,writable FROM workers ORDER BY rowid").fetchall(),
                         [("workspace", "running", 1), ("readonly", "queued", 0), ("web", "queued", 0)])
        self.assertEqual(db.execute("SELECT attempt FROM assignments WHERE parent IS NOT NULL").fetchone(), (0,))
        self.assertEqual(self.panes(), {parent})
        self.assertEqual(self.shows(), [])
        self.gate.sendall(b"go")
        self.gate.close()
        self.wait("review of three workers and serial child", lambda: self.panes() == {parent}
                  and (parent, "finished") in self.shows() and "Reviewed all profiles." in self.screen(parent))
        self.assertEqual(self.shows(), [(parent, "finished")])
        self.assertEqual(log.read_text(), "started\nweb_search_exa\n")
        self.assertEqual(db.execute("SELECT a.thread,w.state,m.handled FROM workers w "
                                    "JOIN assignments a ON w.assignment=a.id JOIN messages m ON w.message=m.id").fetchall(),
                         [(session, "done", 1)] * 3)

    def start_background(self, mode):
        # The headless Pi starts with --no-extensions. Give it only the offline
        # provider, not the interactive owner's extensions or tools.
        profiles = self.agent / "agents"
        profiles.mkdir()
        extension = str(THREADS / "test/tui-provider.ts")
        (profiles / "gated.md").write_text(
            "---\nname: gated\ndescription: Offline worker.\ntools: read,bash\n"
            f"extensions: {json.dumps([extension])}\n---\nGATED_PROFILE\n")
        (self.parent / "owner.txt").write_text("END\n")
        listener = self.listen_for_worker()
        self.coordinator, _ = self.start_coordinator(
            f"BACKGROUND_ROOT:{mode}", subagents={"concurrency": 1},
            **({"defaultTools": ["+codemode"], "compaction": {"keepRecentTokens": 1}} if mode == "FORK" else {}),
            packages=[str(THREADS), str(THREADS.parent / "notifi"), str(THREADS.parent / "delegate")])
        self.owner, = self.wait("owner pane", lambda: self.panes() - {self.coordinator})
        self.db = sqlite3.connect(self.agent / "threads.db")
        self.addCleanup(self.db.close)
        self.assignment, self.session = self.db.execute(
            "SELECT id, thread FROM assignments WHERE parent IS NOT NULL").fetchone()
        self.tasks = self.agent / "subagents" / self.session
        self.accept_worker(listener)
        boundary = "waiting-in-tool" if mode == "WAIT" else "settled"
        self.wait("owner waiting", lambda: f"{self.owner} {boundary}" in self.events.read_text())
        if mode != "WAIT":
            self.wait("owner released its slot", lambda: self.db.execute(
                "SELECT state, slot FROM assignments WHERE id=?", (self.assignment,)).fetchone() == ("waiting", 0))
        self.assertEqual(self.worker_status("first"), "running")
        self.assertFalse(select.select([self.gate], [], [], 0)[0], "Gated tool exited early")
        self.assertEqual(self.shows(), [])
        self.assertEqual(self.db.execute("SELECT count(*) FROM messages WHERE kind='report'").fetchone(), (0,))

    def worker_status(self, name):
        return json.loads((self.tasks / name / "meta.json").read_text())["status"]

    def owner_entries(self):
        transcript, = (self.agent / "sessions").rglob(f"*_{self.session}.jsonl")
        return [json.loads(line) for line in transcript.read_text().splitlines()]

    def finish_background(self, settlements):
        self.gate.sendall(b"go")
        self.gate.close()
        self.wait("owner report and coordinator settlement", lambda:
                  self.panes() == {self.coordinator} and (self.coordinator, "finished") in self.shows())
        label = (self.parent / "worker.txt").read_text()
        self.assertIn(f"{self.coordinator} reply Accepted:{label}\n", self.events.read_text())
        self.assertEqual(self.worker_status("first"), "done")
        self.assertEqual(self.shows(), [(self.coordinator, "finished")])
        events = self.events.read_text()
        self.assertEqual(events.count(f"{self.owner} settled"), settlements, events)
        self.assertEqual(events.count(f"{self.coordinator} settled"), 2, events)
        self.assertEqual(self.db.execute("SELECT state FROM assignments").fetchall(), [("completed",)] * 2)
        entries = self.owner_entries()
        self.assertFalse(any(e.get("customType") == "subagent-result" for e in entries))
        mail, = [e for e in entries if e.get("customType") == "thread-mail" and "[subagent " in e["content"]]
        self.assertIn("NOT human approval", mail["content"])
        self.assertIn("[subagent first ", mail["content"])
        self.assertIn(f"Worker answer:{label}", mail["content"])
        receipts = self.db.execute("SELECT recipient, receipt, handled FROM messages WHERE kind='worker'").fetchall()
        self.assertEqual(receipts, [(self.assignment, mail["id"], 1)])
        self.assertEqual([(e["kind"], e["note"], e["provider"], e["model"], e["usage"]["totalTokens"])
                          for e in entries if e["type"] == "usage"], [("subagent", "first", "threads-test", "mock", 12)] * 2)

    def test_background_idle(self):
        self.start_background("IDLE")
        self.assertEqual((self.parent / "owner.txt").read_text(), "independent\nEND\n")
        attempt, = [e["message"] for e in self.owner_entries() if e.get("message", {}).get("toolName") == "thread_complete"]
        self.assertTrue(attempt["isError"], attempt)
        self.finish_background(settlements=2)

    def test_background_refused_input(self):
        self.start_background("IDLE")
        self.send(self.coordinator, "REJECTED_INPUT")
        self.wait("rejected before model request", lambda: "Checkout busy" in self.screen(self.coordinator))
        self.gate.sendall(b"go")
        self.gate.close()
        self.wait("mail woke coordinator", lambda: "reply Accepted:" in self.events.read_text())
        session, = self.db.execute("SELECT thread FROM assignments WHERE parent IS NULL").fetchone()
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        self.assertNotIn("REJECTED_INPUT", transcript.read_text())

    def test_background_fork_and_compact(self):
        self.start_background("FORK")
        self.gate.sendall(b"go")
        self.gate.close()
        self.wait("both workers discarded", lambda: self.db.execute(
            "SELECT background,discarded FROM workers ORDER BY rowid").fetchall() == [(1, 1), (0, 1)])
        transcript, = (self.agent / "sessions").rglob(f"*_{self.session}.jsonl")
        for answer in ("Worker answer:", "Second answer."):
            self.assertIn(answer, transcript.read_text())
        fork = self.open("--fork", transcript)
        # The startup warning can scroll above a replayed two-worker transcript.
        self.tmux("resize-window", "-t", fork, "-y", "100")
        self.wait("fork ready", lambda: "Fork has no thread authority" in self.screen(fork))
        self.send(fork, "MASKED_FORK")
        self.wait("fork filtered", lambda: f"{fork} reply Fork masked." in self.events.read_text())
        self.wait("fork idle", lambda: f"{fork} settled" in self.events.read_text())
        self.send(fork, "/threads scope")
        self.wait("new directive", lambda: "User directive for this coordination tree" in self.screen(fork))
        self.send(fork, "INDEPENDENT_FORK_SCOPE")
        self.wait("fork assigned", lambda: self.db.execute(
            "SELECT 1 FROM assignments WHERE parent IS NULL AND constraintsText='INDEPENDENT_FORK_SCOPE'").fetchone())
        self.send(fork, "MASKED_FORK_SCOPED")
        self.wait("scoped fork filtered", lambda: f"{fork} reply Scoped fork masked." in self.events.read_text())
        self.send(fork, "/compact MASKED_COMPACTION")
        self.wait("summary filtered", lambda: self.events.read_text().count(f"{fork} reply Summary masked.") == 2)

    def test_background_wait(self):
        self.start_background("WAIT")
        self.assertNotIn(f"{self.owner} settled", self.events.read_text())
        self.finish_background(settlements=1)
        result, = [e["message"] for e in self.owner_entries() if e.get("message", {}).get("toolName") == "subagent_wait"]
        self.assertNotIn("Worker answer:", json.dumps(result["content"]))

    def check_background_stopped(self):
        self.wait("gated bash stopped", lambda: select.select([self.gate], [], [], 0)[0])
        self.assertEqual(self.gate.recv(1), b"")
        self.wait("interruption reported", lambda: (self.coordinator, "error") in self.shows()
                  and "Inspect interrupted owner." in self.screen(self.coordinator))
        self.assertEqual(self.db.execute("SELECT state FROM assignments WHERE id=?", (self.assignment,)).fetchone(),
                         ("interrupted",))
        self.assertNotIn((self.coordinator, "finished"), self.shows())
        self.assertFalse((self.parent / "worker.txt").exists())
        self.assertEqual(self.events.read_text().count(f"{self.owner} settled"), 1)
        self.assertFalse(any(e.get("customType") == "subagent-result" or "[subagent " in e.get("content", "")
                             for e in self.owner_entries()))
        self.assertEqual(self.db.execute("SELECT id FROM messages WHERE kind='worker' AND "
                                         "(receipt IS NOT NULL OR handled=0)").fetchall(), [])

    def test_background_pause(self):
        self.start_background("PAUSE")
        self.send(self.coordinator, f"/threads pause {self.assignment}")
        self.wait("paused", lambda: self.db.execute(
            "SELECT paused FROM assignments WHERE id=?", (self.assignment,)).fetchone() == (1,))
        self.gate.sendall(b"go")
        self.gate.close()
        self.wait("first done with second parked", lambda: self.worker_status("first") == "done")
        self.assertEqual(self.worker_status("second"), "queued")
        self.assertEqual(self.events.read_text().count(f"{self.owner} settled"), 1)
        self.send(self.coordinator, f"/threads show {self.assignment}")
        self.wait("worker detail", lambda: "done · unread" in self.screen(self.coordinator)
                  and "background · queued" in self.screen(self.coordinator))
        self.send(self.coordinator, f"/threads resume {self.assignment}")
        self.wait("resume question", lambda: f"resume {self.assignment}?" in self.screen(self.coordinator))
        self.tmux("send-keys", "-t", self.coordinator, "Enter")
        self.wait("resumed, continued and reviewed", lambda:
                  self.panes() == {self.coordinator} and (self.coordinator, "finished") in self.shows())
        self.assertIn("Continuation verified.", self.events.read_text())
        self.assertEqual(self.db.execute("SELECT name,background,state FROM workers ORDER BY rowid").fetchall(),
                         [("first", 1, "done"), ("second", 1, "done"), ("second", 0, "done")])
        self.assertEqual(self.db.execute("SELECT count(*) FROM messages WHERE kind='worker' AND handled=1").fetchone(), (2,))
        result, = [e["message"] for e in self.owner_entries() if e.get("message", {}).get("toolName") == "subagent_continue"]
        self.assertEqual(self.db.execute("SELECT id,foregroundSettled FROM workers WHERE background=0").fetchone(),
                         (result["details"]["threadWorker"], 1))

    def test_background_cancel_one(self):
        self.start_background("CANCEL")
        # An unresponsive Pi cannot run its JS handler to kill a detached Bash.
        pid, session = self.db.execute("SELECT pid, session FROM workers").fetchone()
        self.assertIn(f"worker startup {session} {pid}\n", self.events.read_text())
        def unstick():
            # On an early test failure, don't strand a stopped Pi that can't
            # react to EOF from its owner. Verify this exact fixture first.
            ps = subprocess.run(["ps", "-p", str(pid), "-o", "args="], capture_output=True, text=True)
            if session in ps.stdout and str(self.tasks) in ps.stdout:
                try:
                    os.kill(pid, signal.SIGCONT)
                except ProcessLookupError:
                    pass

        self.addCleanup(unstick)
        os.kill(pid, signal.SIGSTOP)
        self.send(self.owner, "STOP_ONE")
        self.wait("one worker stopped", lambda: select.select([self.gate], [], [], 0)[0])
        self.assertEqual(self.gate.recv(1), b"")
        self.wait("cancellation reviewed", lambda: "Reviewed cancellation." in self.screen(self.coordinator)
                  and (self.coordinator, "finished") in self.shows())
        self.assertEqual(self.worker_status("first"), "cancelled")
        self.assertEqual(self.events.read_text().count(" call subagent_cancel"), 1)
        self.assertFalse((self.parent / "worker.txt").exists())
        self.assertEqual(self.db.execute("SELECT state FROM assignments WHERE id=?", (self.assignment,)).fetchone(),
                         ("completed",))
        self.assertEqual(self.db.execute("SELECT kind,handled FROM messages WHERE kind='worker'").fetchall(),
                         [("worker", 1)])

    def test_background_escape(self):
        self.start_background("WAIT")
        self.tmux("send-keys", "-t", self.owner, "Escape")
        self.check_background_stopped()
        self.assertEqual(self.worker_status("first"), "cancelled")

    def test_background_interrupt(self):
        self.start_background("INTERRUPT")
        self.assertEqual(self.worker_status("second"), "queued")
        self.send(self.coordinator, f"/threads interrupt {self.assignment}")
        self.wait("both cancellations", lambda: all(self.worker_status(name) == "cancelled" for name in ("first", "second")))
        self.check_background_stopped()
        self.assertEqual(self.db.execute("SELECT name, state, discarded FROM workers ORDER BY name").fetchall(),
                         [("first", "cancelled", 1), ("second", "cancelled", 1)])
        self.assertEqual(self.events.read_text().count("worker startup "), 1)
        self.assertEqual(self.panes(), {self.coordinator, self.owner})

    def test_background_reload(self):
        self.start_background("RELOAD")
        self.send(self.owner, "/reload")
        self.wait("reconnected", lambda: f"{self.owner} reload {self.session}" in self.events.read_text())
        self.check_background_stopped()
        self.assertEqual(self.worker_status("first"), "cancelled")
        self.assertEqual(self.db.execute("SELECT state, discarded FROM workers").fetchall(), [("cancelled", 1)])

    def test_background_kill(self):
        self.start_background("KILL")
        self.wait("streaming tool output", lambda: "worker streaming" in self.events.read_text())
        pid = int(self.tmux("display-message", "-pt", self.owner, "#{pane_pid}"))
        self.assertIn(f"{self.owner} startup {self.session} {pid}\n", self.events.read_text())
        os.kill(pid, signal.SIGKILL)  # Only this temporary thread's Pi, never the worker or bash.
        self.wait("owner pane gone", lambda: self.panes() == {self.coordinator})
        self.send(self.coordinator, f"/threads show {self.assignment}")  # reconcile now, not on the next sweep
        self.check_background_stopped()
        self.wait("orphan reconciled", lambda: self.db.execute(
            "SELECT state, discarded FROM workers").fetchall() == [("lost", 1)])

    def test_background_double_loss(self):
        self.start_background("INTERRUPT")
        worker, session = self.db.execute("SELECT pid, session FROM workers WHERE state='running'").fetchone()
        self.assertIn(f"worker startup {session} {worker}\n", self.events.read_text())
        owner = int(self.tmux("display-message", "-pt", self.owner, "#{pane_pid}"))
        self.assertIn(f"{self.owner} startup {self.session} {owner}\n", self.events.read_text())
        os.kill(worker, signal.SIGSTOP)
        try:
            os.kill(owner, signal.SIGKILL)
            self.wait("owner gone", lambda: self.panes() == {self.coordinator})
        finally:
            os.kill(worker, signal.SIGKILL)
        self.send(self.coordinator, f"/threads show {self.assignment}")
        self.check_background_stopped()

    def test_thread_selection(self):
        parent, _ = self.start_coordinator("SELECTION_ROOT")
        self.wait("first thread closed", lambda: "Reopen the saved thread?" in self.screen(parent)
                  and self.panes() == {parent})
        self.send(parent, "yes")
        child, = self.wait("reopened thread", lambda: self.panes() - {parent})
        self.wait("pin reused thread", lambda: "Pin this reused window?" in self.screen(child))
        self.send(child, "yes")
        self.wait("live reuse reviewed", lambda: "All selections reviewed." in self.screen(parent))
        events = self.events.read_text().splitlines()
        self.assertEqual([e.split(" selection ")[1] for e in events if " selection " in e],
                         ["reason high"] * 5 + ["reason low"] * 2 + ["second low"] * 2)
        self.assertEqual(sum(" startup " in e for e in events), 3)  # parent, first child, reopen
        with sqlite3.connect(self.agent / "threads.db") as db:
            rows = db.execute("SELECT thread, model, thinking FROM assignments WHERE parent IS NOT NULL ORDER BY rowid").fetchall()
        self.assertEqual(len({row[0] for row in rows}), 1)
        self.assertEqual([row[1:] for row in rows],
                         [("threads-test/reason", "high"), (None, None), (None, "low"), ("threads-test/second", None)])

    def test_thread_selection_virtual_before_admission(self):
        parent, _ = self.start_coordinator("VIRTUAL_ROOT")
        child, = self.wait("virtual child", lambda: self.panes() - {parent})
        self.wait("virtual route", lambda: "routing placeholder" in self.events.read_text()
                  or "leaked brief" in self.events.read_text())
        self.send(parent, "/threads pause .")
        with sqlite3.connect(self.agent / "threads.db") as db:
            self.wait("parent paused", lambda: db.execute("SELECT paused FROM assignments WHERE parent IS NULL").fetchone() == (1,))
            (self.root / "release-route").touch()
            self.wait("refused first delivery", lambda: f"{child} settled" in self.events.read_text())
            self.assertEqual(db.execute("SELECT state,admitted FROM assignments WHERE decision='virtual'").fetchone(),
                             ("interrupted", 0))
        self.assertNotIn("leaked brief", self.events.read_text())
        self.assertNotIn(f"{child} request ", self.events.read_text())

        # Older sessions persisted the actual envelope before admission.
        # Fork a disposable copy; the original audit trail must remain intact.
        with sqlite3.connect(self.agent / "threads.db") as db:
            session, = db.execute("SELECT thread FROM assignments WHERE decision='virtual'").fetchone()
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        entries = [json.loads(line) for line in transcript.read_text().splitlines()]
        mail, = [e for e in entries if e.get("customType") == "thread-mail"]
        mail["content"] = "SECRET_BRIEF"
        mail["details"] = {k: mail["details"][k] for k in ("recipient", "ids")}
        legacy = self.root / "legacy.jsonl"
        legacy.write_text("".join(json.dumps(entry) + "\n" for entry in entries))
        fork = self.open("--fork", legacy, "--model", "threads-test/router")
        self.wait("fork ready", lambda: "Fork has no thread authority" in self.screen(fork))
        self.send(fork, "Read this old conversation")
        self.wait("legacy routing refused", lambda: "Select a physical model" in self.screen(fork)
                  or "leaked brief" in self.events.read_text())
        self.assertNotIn("leaked brief", self.events.read_text())
        self.assertNotIn(f"{fork} request ", self.events.read_text())

        # A tool can finish after the user switches from a physical model
        # to a router. There is no new input event before that next turn.
        physical = self.open("--fork", legacy, "--model", "threads-test/mock")
        self.wait("physical fork ready", lambda: "Fork has no thread authority" in self.screen(physical))
        (self.parent / "switch.txt").write_text("Switch before continuing.")
        self.send(physical, "SWITCH_MID_TOOL")
        self.wait("switch during tool", lambda: f"{physical} switched" in self.events.read_text())
        self.wait("continuation stopped", lambda: f"{physical} settled" in self.events.read_text())
        self.assertNotIn("leaked brief", self.events.read_text())
        self.assertEqual(self.events.read_text().count(f"{physical} request "), 1)

    def test_thread_selection_missing_for_admitted_mail(self):
        parent, session = self.start_coordinator("Choose a label and review it. Edit decisions.txt in both steps.",
                                                 defaultModel="reason", defaultThinkingLevel="high")
        child, = self.wait("child", lambda: self.panes() - {parent})
        self.wait("trust", lambda: "Trust project folder?" in self.screen(child))
        self.tmux("send-keys", "-t", child, "Enter")
        self.wait("human blocker", lambda: "Which fixture label?" in self.screen(child))
        transcript, = (self.agent / "sessions").rglob(f"*_{session}.jsonl")
        self.send(parent, "/quit")
        self.wait("parent offline", lambda: self.panes() == {child})
        self.send(child, "label=test private-reply")
        self.wait("completed child", lambda: f"{child} settled" in self.events.read_text())
        settings = self.agent / "settings.json"
        settings.write_text(json.dumps(json.loads(settings.read_text()) | {"defaultModel": "mock"}))
        (self.root / "retire-reason").touch()
        reopened = self.open("--session", transcript)
        with sqlite3.connect(self.agent / "threads.db") as db:
            def interrupted():
                return db.execute("SELECT outcome FROM assignments WHERE parent IS NULL AND state='interrupted'").fetchone()
            self.wait("refused automatic fallback", lambda: interrupted() or f"{reopened} request " in self.events.read_text())
            self.assertNotIn(f"{reopened} request ", self.events.read_text())
            self.assertIn("threads-test/reason high", interrupted()[0])

    def test_thread_selection_missing_on_reopen(self):
        parent, _ = self.start_coordinator("SELECTION_ROOT", compaction={"enabled": True, "reserveTokens": 4096, "keepRecentTokens": 16})
        self.wait("first thread closed", lambda: "Reopen the saved thread?" in self.screen(parent)
                  and self.panes() == {parent})
        (self.root / "retire-reason").touch()
        self.send(parent, "yes")
        child, = self.wait("reopened thread", lambda: self.panes() - {parent})
        self.wait("refused fallback", lambda: f"{child} settled" in self.events.read_text()
                  or f"{child} request " in self.events.read_text())
        self.assertNotIn(f"{child} request ", self.events.read_text())
        with sqlite3.connect(self.agent / "threads.db") as db:
            state, admitted, outcome = db.execute(
                "SELECT state,admitted,outcome FROM assignments WHERE decision='reuse-1'").fetchone()
        self.assertEqual((state, admitted), ("interrupted", 0))
        self.assertIn("threads-test/reason", outcome)

    def test_managed_worktree(self):
        source = self.parent / "snapshot.txt"
        source.write_text("committed snapshot\n")
        for args in (["add", "snapshot.txt"], ["commit", "-qm", "snapshot"]):
            subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                            "-c", "core.hooksPath=/dev/null", *args], cwd=self.parent, env=self.env, check=True)
        source.write_text("not committed\n")
        parent, _ = self.start_coordinator("WORKTREE_ROOT")
        self.wait("managed report", lambda: "Reviewed isolated work." in self.screen(parent)
                  and self.panes() == {parent})
        tree, = (self.agent / "thread-worktrees").iterdir()
        self.assertEqual((tree / "snapshot.txt").read_text(), "committed snapshot\n")
        self.assertEqual(source.read_text(), "not committed\n")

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
            overrides = ["--model", "threads-test/reason", "--thinking", "high"] if action == "quit" else []
            parent = self.open("--session", transcript, *overrides)  # No prompt to remind it to continue.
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
        if action == "quit":
            self.assertEqual([e["message"]["model"] for e in entries if e.get("message", {}).get("role") == "assistant"][-1],
                             "reason")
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
