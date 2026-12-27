#!/usr/bin/env python3
"""Tests for notifi. Run: python3 scripts/notifi/test_notifi.py

Builds notifi first. Everything external is a disposable tmux server on a
private socket, with real attached clients in a pty, a stub on PATH or, for
Hyprland and the session bus, a socket answered from here. So there are no
real notifications, Hyprland dispatches, terminals or bus calls, and no
running server is touched.
"""

import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import suppress
from pathlib import Path
from typing import NamedTuple

CRATE = Path(__file__).resolve().parent
NOTIFI = CRATE / "target" / "release" / "notifi"
MACOS = sys.platform == "darwin"
linux_only = unittest.skipUnless(sys.platform == "linux", "requires Hyprland backend")
macos_only = unittest.skipUnless(MACOS, "requires macOS backend")
# The default macOS temp directory can overflow a Unix socket path.
ROOT = Path(tempfile.mkdtemp(prefix="notifi-test-", dir="/tmp" if MACOS else None))
BIN, LOGS, STATE = ROOT / "bin", ROOT / "logs", ROOT / "run" / "notifi"
# Where notifi looks for Hyprland instances: one directory each.
HYPR = ROOT / "run" / "hypr"

STUBS = {
    # Prints an id, then either the chosen action or nothing until killed.
    "notify-send": r"""
printf '%s\037' "$@" >> "$NOTIFI_TEST_DIR/notify-send.log"
echo >> "$NOTIFI_TEST_DIR/notify-send.log"
echo 7
if [ -n "$NOTIFI_TEST_ACTION" ]; then echo "$NOTIFI_TEST_ACTION"; exit 0; fi
exec sleep 30
""",
    "mac-helper": r"""
if [ "$1" = remove ]; then
    echo "$2" >> "$NOTIFI_TEST_DIR/remove.log"
    exit 0
fi
printf '%s\037' "$@" >> "$NOTIFI_TEST_DIR/show.log"
printf '\036' >> "$NOTIFI_TEST_DIR/show.log"
if [ -n "$NOTIFI_TEST_RESTART" ]; then
    "$HOME/.local/bin/notifi" start
fi
if [ -n "$NOTIFI_TEST_EXIT" ]; then echo "permission denied" >&2; fi
exit "${NOTIFI_TEST_EXIT:-0}"
""",
    "osascript": r"""
printf '%s\037' "$@" >> "$NOTIFI_TEST_DIR/osascript.log"
printf '\036' >> "$NOTIFI_TEST_DIR/osascript.log"
if [ -n "$NOTIFI_TEST_RESTART" ]; then
    "$HOME/.local/bin/notifi" start
fi
if [ -n "$NOTIFI_TEST_ATTACH" ]; then
    IFS= read -r tty < "$NOTIFI_TEST_DIR/new-tty"
    echo "new:$tty"
    exit 0
fi
echo "${NOTIFI_TEST_TTY:-$7}"
exit "${NOTIFI_TEST_EXIT:-0}"
""",
    "ghostty": r"""
{
	printf 'TMUX=%s HIS=%s WAYLAND=%s\n' \
		"$TMUX" "$HYPRLAND_INSTANCE_SIGNATURE" "$WAYLAND_DISPLAY"
	printf '%s\n' "$@"
} > "$NOTIFI_TEST_DIR/ghostty.log"
""",
}


def base_env() -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in ("TMUX", "TMUX_PANE", "HYPRLAND_INSTANCE_SIGNATURE")
        and not key.startswith("SSH_")
    }
    return env | {
        "PATH": f"{BIN}:{os.environ['PATH']}",
        "TERM": "xterm-256color",
        "HOME": str(ROOT),
        "NOTIFI_TEST_DIR": str(LOGS),
        "XDG_RUNTIME_DIR": str(ROOT / "run"),
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={ROOT / 'bus'}",
    }


class Server(NamedTuple):
    socket: str
    pid: str
    session_id: str
    window_id: str
    pane_id: str


servers: dict[str, Server] = {}
clients: list[subprocess.Popen] = []


def tmux(server: Server, *args: str) -> str:
    # Only sockets created here are ever addressed.
    assert server.socket.startswith(str(ROOT))
    return subprocess.run(
        ["tmux", "-N", "-S", server.socket, *args],
        env=base_env(),
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def start_server(name: str, ssh_started: bool = False) -> Server:
    socket = str(ROOT / name)
    # tmux asks systemd, on the session bus, for a scope to start each
    # pane's command in, and waits for it: the bus here would never finish
    # that, so the servers get none and start their commands as they are.
    env = base_env() | {
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={ROOT / 'none'}"
    }
    if ssh_started:
        env["SSH_CONNECTION"] = "10.0.0.2 1 10.0.0.1 22"
    subprocess.run(
        ["tmux", "-f", "/dev/null", "-S", socket]
        + ["new-session", "-d", "-s", "test", "/bin/sh"],
        env=env,
        check=True,
    )
    probe = Server(socket, "", "", "", "")
    fields = "#{pid}\t#{session_id}\t#{window_id}\t#{pane_id}"
    server = Server(
        socket, *tmux(probe, "display-message", "-p", fields).split("\t")
    )
    servers[name] = server
    return server


def notifi(
    server: Server | None,
    *args: str,
    stdin: str = "",
    expected_exit: int = 0,
    **extra: str,
) -> str:
    """Runs notifi as an agent in the server's first pane would.

    Without a server it runs outside tmux, as a desktop key bind would.
    The timeout also checks that `show` returns while its notification is
    still up, without holding the caller's pipes open.
    """
    env = base_env()
    if server:
        env["TMUX"] = f"{server.socket},{server.pid},0"
        env["TMUX_PANE"] = server.pane_id
    env |= extra
    done = subprocess.run(
        [str(NOTIFI), *args],
        env=env,
        input=stdin,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert done.returncode == expected_exit, done.stderr
    return (done.stderr if expected_exit else done.stdout).strip()


def until(condition, timeout: float = 3) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise TimeoutError
        time.sleep(0.02)


def attach(
    session: str, server: Server | None = None, stdout=subprocess.DEVNULL
) -> int:
    """Attaches a real tmux client, standing in for a Ghostty window.

    To the local server, unless another is given. Its terminal has focus,
    as far as tmux knows, until `blur` says otherwise.
    """
    server = server or servers["local"]
    command = f"exec tmux -S '{server.socket}' attach-session -t {session}"
    script = (
        ["script", "-q", "/dev/null", "/bin/sh", "-c", command]
        if MACOS
        else ["script", "-qfc", command, "/dev/null"]
    )
    client = subprocess.Popen(
        script,
        env=base_env(),
        stdin=subprocess.PIPE,
        stdout=stdout,
        stderr=subprocess.DEVNULL,
    )
    clients.append(client)
    until(lambda: session in client_sessions(server).split("\n"))
    return client.pid


def client_sessions(server: Server | None = None) -> str:
    server = server or servers["local"]
    return tmux(server, "list-clients", "-F", "#{session_name}")


def blur(server: Server) -> None:
    """The terminal of the client attached last loses focus, and says so."""
    clients[-1].stdin.write(b"\x1b[O")
    clients[-1].stdin.flush()
    flags = lambda: tmux(server, "list-clients", "-F", "#{client_flags}")
    until(lambda: "focused" not in flags())


def marks(server: Server) -> dict[str, str]:
    """What each pane of a server says its agent is, for tmux's tree."""
    panes = tmux(server, "list-panes", "-a", "-F", "#{pane_id}=#{@notifi}")
    said = (pane.partition("=") for pane in panes.split("\n"))
    return {pane: mark for pane, _, mark in said if mark}


# What the fake Hyprland answers each request with.
desktop: dict[str, list] = {}


def serve_hyprland(listener: socket.socket) -> None:
    """Answers on Hyprland's request socket, and logs the dispatches."""
    while True:
        connection, _ = listener.accept()
        with connection, suppress(OSError):
            request = connection.recv(8192).decode()
            if request.startswith("/dispatch "):
                with open(LOGS / "dispatch.log", "a") as log:
                    log.write(request.removeprefix("/dispatch ") + "\n")
                reply = "ok"
            else:
                reply = json.dumps(desktop.get(request, "unknown request"))
            connection.sendall(reply.encode())


def hyprland(window_pid: int | None, workspace: int = 1) -> None:
    """Has Hyprland running, with one window or none; workspace 1 is shown.

    Until then, and again after each test, none is: without its lock file
    the instance doesn't count.
    """
    window = {
        "address": "0xabc",
        "pid": window_pid,
        "mapped": True,
        "hidden": False,
        "focusHistoryID": 0,
        "workspace": {"id": workspace},
    }
    desktop["j/clients"] = [window] if window_pid else []
    desktop["j/monitors"] = [
        {"activeWorkspace": {"id": 1}, "specialWorkspace": {"id": 0}}
    ]
    (HYPR / "live" / "hyprland.lock").write_text(f"{os.getpid()}\nwayland-9\n")


# The notification daemon on the fake session bus: its bus name, None while
# none runs, and how many notifications it has on screen.
daemon: dict = {"owner": None, "displayed": 0}
# The calls made on that bus, as "<method> <arguments>".
bus_log: list[str] = []


def bus_text(text: str) -> bytes:
    return struct.pack("<I", len(text)) + text.encode() + b"\0"


def bus_message(kind: int, fields: dict, signature="", body=b"") -> bytes:
    """A message in the bus's wire format; `fields` are its header fields."""
    if signature:
        fields = fields | {8: signature}
    array = b""
    for code, value in fields.items():
        array += b"\0" * (-len(array) % 8)
        if isinstance(value, int):
            array += bytes([code, 1, ord("u"), 0]) + struct.pack("<I", value)
        elif code == 8:
            array += bytes([code, 1, ord("g"), 0, len(value)])
            array += value.encode() + b"\0"
        else:
            kind_of = "o" if code == 1 else "s"
            array += bytes([code, 1, ord(kind_of), 0]) + bus_text(value)
    message = struct.pack(
        "<cBBBIII", b"l", kind, 0, 1, len(body), 1, len(array)
    )
    message += array
    return message + b"\0" * (-len(message) % 8) + body


def bus_fields(array: bytes) -> dict:
    """The header fields of a message, by code."""
    fields, at = {}, 0
    while at < len(array):
        code, kind = array[at], chr(array[at + 2])
        at += 4
        if kind == "g":
            length = array[at]
            fields[code] = array[at + 1 : at + 1 + length].decode()
            at += length + 2
        else:
            (number,) = struct.unpack_from("<I", array, at)
            at += 4
            if kind == "u":
                fields[code] = number
            else:
                fields[code] = array[at : at + number].decode()
                at += number + 1
        at += -at % 8
    return fields


def bus_arguments(body: bytes, signature: str) -> list:
    """The arguments of a call: strings and 32-bit numbers."""
    arguments, at = [], 0
    for kind in signature:
        at += -at % 4
        (number,) = struct.unpack_from("<I", body, at)
        at += 4
        if kind == "s":
            arguments.append(body[at : at + number].decode())
            at += number + 1
        else:
            arguments.append(number)
    return arguments


def answer_bus(connection: socket.socket) -> None:
    """Answers one connection as the bus and as dunst would."""
    with connection, connection.makefile("rb") as stream, suppress(OSError):
        while (line := stream.readline()) != b"BEGIN\r\n":
            if not line:
                return
            if b"AUTH" in line:
                connection.sendall(b"OK 0123456789abcdef\r\n")
        while header := stream.read(16):
            body_length, serial, fields_length = struct.unpack("<4xIII", header)
            fields = bus_fields(stream.read(fields_length))
            stream.read(-fields_length % 8)
            arguments = bus_arguments(
                stream.read(body_length), fields.get(8, "")
            )
            method, reply = fields[3], {5: serial}
            if method == "Hello":
                # The bus says so twice, the second time in a signal.
                named = {1: "/org/freedesktop/DBus", 2: "org.freedesktop.DBus"}
                named |= {3: "NameAcquired"}
                answer = bus_message(2, reply, "s", bus_text(":1.99"))
                answer += bus_message(4, named, "s", bus_text(":1.99"))
                connection.sendall(answer)
                continue
            bus_log.append(" ".join([method, *map(str, arguments)]))
            if method == "GetNameOwner" and not daemon["owner"]:
                error = "org.freedesktop.DBus.Error.NameHasNoOwner"
                answer = bus_message(3, reply | {4: error})
            elif method == "GetNameOwner":
                answer = bus_message(2, reply, "s", bus_text(daemon["owner"]))
            elif method == "Get":
                shown = b"\1u\0\0" + struct.pack("<I", daemon["displayed"])
                answer = bus_message(2, reply, "v", shown)
            else:
                answer = bus_message(2, reply)
            connection.sendall(answer)


def serve_bus(listener: socket.socket) -> None:
    while True:
        connection, _ = listener.accept()
        threading.Thread(
            target=answer_bus, args=[connection], daemon=True
        ).start()


def bus_calls(method: str) -> list[str]:
    return [call for call in bus_log if call.startswith(method)]


def read(name: str) -> str:
    return (LOGS / name).read_text() if (LOGS / name).exists() else ""


def deliveries() -> list[list[str]]:
    if MACOS:
        lines = filter(None, read("show.log").split("\x1e"))
    else:
        lines = filter(None, read("notify-send.log").split("\n"))
    return [line.split("\x1f")[:-1] for line in lines]


def records() -> list[dict]:
    return [json.loads(path.read_text()) for path in STATE.glob("*.json")]


def showing() -> list[int]:
    """The notify-send process of every notification notifi has on record."""
    return [record["toast"]["pid"] for record in records() if "toast" in record]


def close_notifications() -> None:
    """Closes every notification from the desktop, as Super+N would."""
    for pid in showing():
        with suppress(OSError):
            os.kill(pid, signal.SIGTERM)
    until(lambda: not showing())


TRANSCRIPT = ROOT / "transcript.jsonl"


def hook(event: str) -> str:
    """What Claude Code gives a hook on its standard input."""
    return json.dumps(
        {"hook_event_name": event, "transcript_path": str(TRANSCRIPT)}
    )


def transcribe(*rows: dict) -> None:
    """Adds rows to the transcript, as Claude Code does during a turn."""
    with TRANSCRIPT.open("a") as transcript:
        for row in rows:
            transcript.write(json.dumps(row) + "\n")


def said(who: str, *content: dict | str) -> dict:
    """A turn in the transcript: its text, or its blocks."""
    text = len(content) == 1 and isinstance(content[0], str)
    content = content[0] if text else list(content)
    return {"type": who, "message": {"role": who, "content": content}}


INTERRUPTED = {"type": "text", "text": "[Request interrupted by user]"}
TOOL_INTERRUPTED = [
    said("assistant", {"type": "tool_use", "id": "1", "name": "Bash"}),
    said("user", {"type": "tool_result", "tool_use_id": "1", "content": "no"}),
    said(
        "user",
        {"type": "text", "text": "[Request interrupted by user for tool use]"},
    ),
    {"type": "system", "subtype": "turn_duration"},
]


def pane_of(server: Server, target: str) -> str:
    return tmux(server, "display-message", "-p", "-t", target, "#{pane_id}")


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def setUpModule() -> None:
    # From its directory, where .cargo/config.toml is.
    subprocess.run(
        ["cargo", "build", "--release", "--locked"], cwd=CRATE, check=True
    )
    for directory in (BIN, LOGS, HYPR / "live", HYPR / "stale"):
        directory.mkdir(parents=True)
    (ROOT / ".local/bin").mkdir(parents=True)
    (ROOT / ".local/bin/notifi").symlink_to(NOTIFI)
    if MACOS:
        helper = ROOT / "Applications/Notifi.app/Contents/MacOS/Notifi"
        helper.parent.mkdir(parents=True)
        helper.symlink_to(BIN / "mac-helper")
        subprocess.run(
            ["swiftc", "-typecheck", CRATE / "macos/Notifi.swift"], check=True
        )
    bus = socket.socket(socket.AF_UNIX)
    bus.bind(str(ROOT / "bus"))
    bus.listen()
    threading.Thread(target=serve_bus, args=[bus], daemon=True).start()
    for name, script in STUBS.items():
        (BIN / name).write_text(f"#!/bin/sh{script}")
        (BIN / name).chmod(0o755)
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(HYPR / "live" / ".socket.sock"))
    listener.listen()
    threading.Thread(
        target=serve_hyprland, args=[listener], daemon=True
    ).start()
    # A Hyprland that crashed leaves its directory behind. Its lock is the
    # newest here, so only the dead pid tells that it is gone.
    crashed = subprocess.Popen(["true"])
    crashed.wait()
    lock = HYPR / "stale" / "hyprland.lock"
    lock.write_text(f"{crashed.pid}\nwayland-1\n")
    later = time.time() + 3600
    os.utime(lock, (later, later))
    start_server("local,with-comma")
    servers["local"] = servers.pop("local,with-comma")
    start_server("remote", ssh_started=True)
    tmux(servers["local"], "new-session", "-d", "-s", "other", "/bin/sh")


def tearDownModule() -> None:
    for server in servers.values():
        tmux(server, "kill-server")  # never a bare kill-server
    shutil.rmtree(ROOT)


class NotifiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.local, self.remote = servers["local"], servers["remote"]

    def tearDown(self) -> None:
        close_notifications()
        for record in STATE.glob("*.json"):
            record.unlink()
        for client in clients:
            client.kill()
            client.communicate()
        clients.clear()
        for server in servers.values():
            until(lambda server=server: client_sessions(server) == "")
            tmux(server, "set-option", "-su", "@notifi-desktop")
            for pane in marks(server):
                tmux(server, "set-option", "-pu", "-t", pane, "@notifi")
        tmux(self.local, "select-window", "-t", self.local.window_id)
        (HYPR / "live" / "hyprland.lock").unlink(missing_ok=True)
        shutil.rmtree(LOGS)
        LOGS.mkdir()
        TRANSCRIPT.unlink(missing_ok=True)
        daemon.update(owner=None, displayed=0)
        bus_log.clear()

    @linux_only
    def test_local_server_allows_delivery_despite_stale_ssh_variables(self):
        outcome = notifi(
            self.local,
            *["show", "--app", "pi", "-v"],
            SSH_CONNECTION="stale from an old attach",
        )
        self.assertEqual(outcome, "sent")
        self.assertEqual(
            deliveries(),
            [
                ["--app-name=pi", "--urgency=normal", "--expire-time=0"]
                + ["--print-id", "--wait", "--action=focus=Focus"]
                + ["--", "test:0", "Task Finished"]
            ],
        )

    @macos_only
    def test_macos_banners_leave_agents_available_in_tmux(self):
        for event, body in (
            ("finished", "Task Finished"),
            ("attention", "Needs Input"),
            ("error", "Task Failed"),
        ):
            notifi(self.local, "start", "--app", "pi")
            outcome = notifi(
                self.local, "show", "--app", "pi", "--event", event, "-v",
                SSH_CONNECTION="stale from an old attach",
            )
            self.assertEqual(outcome, "sent")
            banner = records()[0]["banner"]
            self.assertEqual(deliveries()[-1], ["show", banner, "test:0", body])
            self.assertEqual(showing(), [])
            self.assertEqual(notifi(None, "pending"), f"test:0\t{body}\tpending")
        self.assertEqual(len(deliveries()), 3)
        attach("other")
        notifi(self.local, "next", "--tmux", TMUX=self.key("other"))
        self.assertEqual(client_sessions(), "test")
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Failed")
        until(lambda: len(read("remove.log").splitlines()) == 3)
        self.assertCountEqual(read("remove.log").splitlines(), [d[1] for d in deliveries()])
        notifi(self.local, "dismiss")
        self.assertEqual(records(), [])

    @macos_only
    def test_macos_suppresses_visible_stops_and_manual_interruptions(self):
        attach("test")
        for event in ("finished", "attention"):
            outcome = notifi(self.local, "show", "--event", event, "-v")
            self.assertEqual(outcome, "visible")
            self.assertEqual(marks(self.local), {self.local.pane_id: "seen"})
        self.assertEqual(deliveries(), [])
        notifi(self.local, "show", "--event", "error")
        notifi(self.local, "show", "--force")
        blur(self.local)
        notifi(self.local, "show", "--event", "attention")
        self.assertEqual(marks(self.local), {self.local.pane_id: "pending"})
        notifi(self.local, "show", "--event", "aborted")
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Aborted")
        self.assertEqual(
            [args[-1] for args in deliveries()],
            ["Task Failed", "Task Finished", "Needs Input"],
        )

    @macos_only
    def test_macos_plain_notification_passes_title_as_data(self):
        title = '-e "quoted" π'
        notifi(None, "show", "--app", title)
        notifi(None, "show", "--event", "aborted")
        notifi(None, "show", SSH_TTY="/dev/ttys001")
        (args,) = deliveries()
        self.assertEqual(args, ["show", "", title, "Task Finished"])
        self.assertEqual(records(), [])

    @macos_only
    def test_macos_failed_submission_keeps_the_waiting_agent(self):
        error = notifi(self.local, "show", expected_exit=1, NOTIFI_TEST_EXIT="1")
        self.assertIn("Notifi.app failed: permission denied", error)
        self.assertNotIn("banner", records()[0])
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Finished\tpending")
        self.assertEqual(marks(self.local), {self.local.pane_id: "pending"})

    @macos_only
    def test_click_follows_a_moved_pane_and_switches_the_client(self):
        server = self.local
        pane = tmux(server, "split-window", "-dP", "-F", "#{pane_id}", "-t", "test:", "/bin/sh")
        self.addCleanup(tmux, server, "kill-pane", "-t", pane)
        notifi(server, "show", TMUX_PANE=pane)
        banner = records()[0]["banner"]
        tmux(server, "join-pane", "-d", "-s", pane, "-t", "other:")
        attach("test")
        tty = tmux(server, "list-clients", "-F", "#{client_tty}")
        notifi(None, "focus-banner", banner)
        self.assertEqual(client_sessions(), "other")
        self.assertEqual(pane_of(server, "other:"), pane)
        self.assertEqual(marks(server), {pane: "seen"})
        self.assertNotIn("banner", records()[0])
        args = read("osascript.log").split("\x1f")[:-1]
        session = tmux(server, "display-message", "-pt", pane, "#{session_id}")
        self.assertEqual(args[2:], ["--", shutil.which("tmux"), server.socket, session, tty])
        subprocess.run(
            ["osacompile", "-o", ROOT / "focus.scpt", *args[:2]], check=True
        )
        until(lambda: banner in read("remove.log"))

    @macos_only
    def test_click_prefers_same_session_and_checks_ghostty_result(self):
        attach("test")
        tty = tmux(self.local, "list-clients", "-F", "#{client_tty}")
        attach("other")
        notifi(self.local, "show", "--force")
        banner = records()[0]["banner"]
        for extra in ({"NOTIFI_TEST_EXIT": "1"}, {"NOTIFI_TEST_TTY": "/dev/gone"}):
            notifi(None, "focus-banner", banner, expected_exit=1, **extra)
            self.assertEqual(marks(self.local), {self.local.pane_id: "pending"})
        notifi(None, "focus-banner", banner)
        self.assertEqual(read("osascript.log").split("\x1f")[6], tty)
        self.assertCountEqual(client_sessions().splitlines(), ["test", "other"])
        self.assertEqual(marks(self.local), {self.local.pane_id: "seen"})

    @macos_only
    def test_click_without_a_ghostty_client_opens_the_right_session(self):
        notifi(self.local, "show")
        # The script is asked to create a window with no clients yet.
        # Give it the TTY of a client attached after that request.
        fifo = LOGS / "new-tty"
        os.mkfifo(fifo)

        def new_window():
            until(lambda: read("osascript.log"))
            attach("test")
            tty = tmux(self.local, "list-clients", "-F", "#{client_tty}")
            fifo.write_text(tty + "\n")

        worker = threading.Thread(target=new_window, daemon=True)
        worker.start()
        notifi(None, "focus-banner", records()[0]["banner"], NOTIFI_TEST_ATTACH="1")
        worker.join(timeout=1)
        self.assertEqual(client_sessions(), "test")
        args = read("osascript.log").split("\x1f")[:-1]
        self.assertEqual(args[-2:], [self.local.socket, self.local.session_id])
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Finished")

    @macos_only
    def test_stale_click_cannot_visit_a_replacement_or_dead_pane(self):
        notifi(self.local, "show")
        old = records()[0]["banner"]
        notifi(self.local, "show")
        new = records()[0]["banner"]
        self.assertNotEqual(old, new)
        notifi(None, "focus-banner", old)
        self.assertEqual(marks(self.local), {self.local.pane_id: "pending"})
        notifi(self.local, "dismiss")
        notifi(None, "focus-banner", new)
        pane = tmux(self.local, "new-window", "-dP", "-F", "#{pane_id}", "/bin/sh")
        notifi(self.local, "show", TMUX_PANE=pane)
        dead = records()[0]["banner"]
        tmux(self.local, "kill-pane", "-t", pane)
        notifi(None, "focus-banner", dead)
        self.assertEqual(read("osascript.log"), "")
        self.assertEqual(notifi(None, "pending"), "")
        until(lambda: {old, new, dead} <= set(read("remove.log").splitlines()))

    @macos_only
    def test_prompt_during_automation_cancels_the_tmux_switch(self):
        attach("other")
        notifi(self.local, "show")
        banner = records()[0]["banner"]
        notifi(self.local, "focus-banner", banner, NOTIFI_TEST_RESTART="1")
        self.assertEqual(client_sessions(), "other")
        self.assertEqual(marks(self.local), {self.local.pane_id: "running"})
        until(lambda: banner in read("remove.log"))

    @macos_only
    def test_prompt_during_submission_removes_the_late_banner(self):
        notifi(self.local, "show", NOTIFI_TEST_RESTART="1")
        banner = deliveries()[0][1]
        until(lambda: read("remove.log").splitlines().count(banner) == 2)
        self.assertEqual(marks(self.local), {self.local.pane_id: "running"})
        notifi(None, "focus-banner", banner)
        self.assertEqual(read("osascript.log"), "")

    def test_ssh_started_server_keeps_the_agent_without_a_notification(self):
        pane = self.remote.pane_id
        for event, body in (
            ("finished", "Task Finished"),
            ("attention", "Needs Input"),
            ("error", "Task Failed"),
        ):
            outcome = notifi(self.remote, "show", "--event", event, "-v")
            self.assertEqual(outcome, "kept")
            self.assertEqual(
                notifi(None, "pending"), f"test:0\t{body}\tpending"
            )
            self.assertEqual(marks(self.remote), {pane: "pending"})
        # One whose notification would expire is seen as it is.
        outcome = notifi(self.remote, "show", "--event", "aborted", "-v")
        self.assertEqual(outcome, "kept")
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Aborted\tseen")
        self.assertEqual(marks(self.remote), {pane: "seen"})

        # In view is what tmux knows of it: a client with focus on its
        # window, whatever the event.
        attach("test", self.remote)
        outcome = notifi(self.remote, "show", "--event", "error", "-v")
        self.assertEqual(outcome, "visible")
        self.assertEqual(marks(self.remote), {pane: "seen"})
        outcome = notifi(self.remote, "show", "--force", "-v")
        self.assertEqual(outcome, "kept")
        self.assertEqual(marks(self.remote), {pane: "pending"})
        blur(self.remote)
        self.assertEqual(notifi(self.remote, "show", "-v"), "kept")
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Finished\tpending"
        )

        self.assertEqual(deliveries(), [])
        self.assertEqual(notifi(self.remote, "status"), "blocked")
        self.assertEqual(notifi(self.local, "status"), "allowed")
        notifi(self.remote, "dismiss")
        self.assertEqual(records(), [])
        self.assertEqual(marks(self.remote), {})

    def test_notifi_desktop_option_is_read_per_notification(self):
        for mode in ("off", "invalid"):
            tmux(self.local, "set-option", "-s", "@notifi-desktop", mode)
            outcome = notifi(self.local, "show", "--event", "error", "-v")
            self.assertEqual(outcome, "kept")
        self.assertEqual(deliveries(), [])
        tmux(self.remote, "set-option", "-s", "@notifi-desktop", "on")
        notifi(self.remote, "show", "--event", "error")
        self.assertEqual(len(deliveries()), 1)

    @linux_only
    def test_outside_tmux_is_a_plain_notification_and_none_over_ssh(self):
        notifi(None, "show", "--app", "claude", "--event", "error")
        self.assertEqual(
            deliveries(),
            [
                ["--app-name=claude", "--urgency=critical", "--expire-time=0"]
                + ["--print-id", "--wait", "--", "claude", "Task Failed"]
            ],
        )
        notifi(None, "show", "--event", "error", SSH_TTY="/dev/pts/9")
        self.assertEqual(len(deliveries()), 1)
        notifi(None, "dismiss", "--app", "claude")
        self.assertEqual(showing(), [])

    @linux_only
    def test_each_event_has_its_own_text_urgency_and_expiry(self):
        notifi(self.local, "show", "--event", "aborted")
        notifi(self.local, "show", "--event=attention")
        aborted, attention = deliveries()
        self.assertEqual(
            aborted[1:3], ["--urgency=critical", "--expire-time=5000"]
        )
        self.assertEqual(aborted[-1], "Task Aborted")
        self.assertEqual(
            attention[1:3], ["--urgency=normal", "--expire-time=0"]
        )
        self.assertEqual(attention[-1], "Needs Input")

    @linux_only
    def test_focus_aware_events_are_skipped_while_the_window_is_on_screen(self):
        hyprland(attach("test"))
        for event, body in (
            ("finished", "Task Finished"),
            ("attention", "Needs Input"),
        ):
            outcome = notifi(self.local, "show", "--event", event, "-v")
            self.assertEqual(outcome, "visible")
            # It stopped in view: nothing to go to, but it still waits.
            self.assertEqual(notifi(None, "seen"), f"test:0\t{body}")
        self.assertEqual(deliveries(), [])
        self.assertEqual(notifi(None, "pending"), "test:0\tNeeds Input\tseen")
        notifi(self.local, "show", "--event", "error")
        notifi(self.local, "show", "--force")
        self.assertEqual(len(deliveries()), 2)

        hyprland(clients[0].pid, workspace=2)  # same window, off screen
        notifi(self.local, "show")
        self.assertEqual(len(deliveries()), 3)

    @linux_only
    def test_a_notification_is_replaced_and_closed_once_the_window_is_seen(
        self,
    ):
        daemon["owner"] = ":1.5"
        notifi(self.local, "show", "--event", "attention")
        (first,) = showing()
        notifi(self.local, "show")
        (second,) = showing()
        self.assertNotEqual(first, second)
        self.assertFalse(alive(first))
        self.assertEqual(len(bus_calls("CloseNotification")), 1)

        hyprland(attach("test"))
        self.assertEqual(notifi(self.local, "show", "-v"), "visible")
        self.assertEqual(showing(), [])
        self.assertFalse(alive(second))
        self.assertEqual(len(bus_calls("CloseNotification")), 2)

    @linux_only
    def test_focus_after_a_hyprland_restart_reuses_the_live_window(self):
        hyprland(attach("other"))
        notifi(
            self.local,
            "show",
            # Left behind in tmux by the previous Hyprland.
            HYPRLAND_INSTANCE_SIGNATURE="stale",
            NOTIFI_TEST_ACTION="focus",
        )
        until(lambda: read("dispatch.log"))
        self.assertEqual(
            read("dispatch.log"), 'hl.dsp.focus({ window = "address:0xabc" })\n'
        )
        until(lambda: client_sessions() == "test")
        self.assertFalse((LOGS / "ghostty.log").exists())

    @linux_only
    def test_focus_opens_ghostty_when_no_window_hosts_a_client(self):
        tmux(self.local, "new-window", "-d", "-t", "test:", "/bin/sh")
        tmux(self.local, "select-window", "-t", "test:1")
        hyprland(None)
        notifi(
            self.local,
            "show",
            HYPRLAND_INSTANCE_SIGNATURE="stale",
            NOTIFI_TEST_ACTION="focus",
        )
        until(lambda: (LOGS / "ghostty.log").exists() and read("ghostty.log"))
        self.assertEqual(
            read("ghostty.log").strip().split("\n"),
            ["TMUX= HIS=live WAYLAND=wayland-9", "-e", "tmux", "-S"]
            + [
                self.local.socket,
                "attach-session",
                "-t",
                self.local.session_id,
            ],
        )
        window = ["display-message", "-p", "-t", "test", "#{window_id}"]
        until(lambda: tmux(self.local, *window) == self.local.window_id)
        tmux(self.local, "kill-window", "-t", "test:1")

    @linux_only
    def test_dismiss_closes_it_unless_the_daemon_that_issued_it_is_gone(self):
        daemon["owner"] = ":1.5"
        notifi(self.local, "show")
        (pid,) = showing()
        notifi(self.local, "dismiss")
        self.assertEqual(showing(), [])
        self.assertFalse(alive(pid))
        (close,) = bus_calls("CloseNotification")
        self.assertEqual(close, "CloseNotification 7")
        notifi(self.local, "dismiss")  # nothing left to close
        self.assertEqual(len(bus_calls("GetNameOwner")), 2)

        notifi(self.local, "show")
        (pid,) = showing()
        daemon["owner"] = ":1.6"  # dunst restarted
        notifi(self.local, "dismiss")
        self.assertFalse(alive(pid))
        self.assertEqual(len(bus_calls("CloseNotification")), 1)

    @linux_only
    def test_closing_the_notification_leaves_the_agent_pending(self):
        notifi(self.local, "show", "--event", "attention")
        self.assertEqual(notifi(None, "pending"), "")
        close_notifications()
        self.assertEqual(
            notifi(None, "pending"), "test:0\tNeeds Input\tpending"
        )
        self.assertEqual(notifi(None, "seen"), "")

        notifi(self.local, "dismiss")
        self.assertEqual(records(), [])
        self.assertEqual(notifi(None, "pending"), "")
        self.assertEqual(bus_calls("CloseNotification"), [])

    @linux_only
    def test_a_new_notification_ends_the_pending_state(self):
        notifi(self.local, "show")
        close_notifications()
        notifi(self.local, "show", "--event", "error")
        self.assertEqual(len(showing()), 1)
        self.assertEqual(notifi(None, "pending"), "")

        close_notifications()
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Failed\tpending"
        )
        hyprland(attach("test"))
        self.assertEqual(notifi(self.local, "show", "-v"), "visible")
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Finished\tseen")

    @linux_only
    def test_a_notification_that_expires_leaves_the_agent_seen(self):
        notifi(self.local, "show", "--event", "aborted")
        # Outside tmux there is no pane to go back to: nothing is kept.
        notifi(None, "show", "--app", "claude", "--event", "error")
        self.assertEqual(len(showing()), 2)
        close_notifications()  # or a timeout, which looks the same
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Aborted\tseen")
        self.assertEqual(len(records()), 1)

    @linux_only
    def test_closing_it_with_the_pane_on_screen_leaves_the_agent_seen(self):
        notifi(self.local, "show", "--event", "error")
        hyprland(attach("test"))  # the user went to look
        close_notifications()
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Failed\tseen")

        # Only a dismiss forgets it.
        notifi(self.local, "dismiss")
        self.assertEqual(records(), [])

    @linux_only
    def test_next_goes_to_the_pending_agents_then_round_the_seen_ones(self):
        other = pane_of(self.local, "other:")
        notifi(self.local, "show", "--event", "error", TMUX_PANE=other)
        notifi(self.local, "show")
        close_notifications()
        waiting = (
            "other:0\tTask Failed\tpending\ntest:0\tTask Finished\tpending"
        )
        self.assertEqual(notifi(None, "pending"), waiting)

        # Nowhere to focus: it fails and forgets nothing.
        done = subprocess.run(
            [str(NOTIFI), "next"],
            env=base_env(),
            capture_output=True,
            text=True,
        )
        self.assertEqual(done.returncode, 1)
        self.assertIn("Hyprland", done.stderr)
        self.assertEqual(notifi(None, "pending"), waiting)

        hyprland(attach("test"))
        self.assertEqual(notifi(None, "next"), "other:0")
        self.assertEqual(client_sessions(), "other")
        self.assertEqual(
            read("dispatch.log"), 'hl.dsp.focus({ window = "address:0xabc" })\n'
        )
        self.assertEqual(
            notifi(None, "pending"),
            "test:0\tTask Finished\tpending\nother:0\tTask Failed\tseen",
        )
        self.assertEqual(notifi(None, "seen"), "other:0\tTask Failed")
        self.assertEqual(notifi(None, "next"), "test:0")
        self.assertEqual(client_sessions(), "test")
        self.assertEqual(
            notifi(None, "seen"), "other:0\tTask Failed\ntest:0\tTask Finished"
        )

        # Both were gone to: it keeps going round them.
        for title in ("other:0", "test:0", "other:0"):
            self.assertEqual(notifi(None, "next"), title)
        notifi(self.local, "dismiss", TMUX_PANE=other)
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Finished\tseen")

    @linux_only
    def test_next_can_take_only_pending_or_only_seen_agents(self):
        notifi(self.local, "show", TMUX_PANE=pane_of(self.local, "other:"))
        notifi(self.local, "show")
        close_notifications()
        hyprland(attach("test"))
        self.assertEqual(notifi(None, "next", "--seen"), "")
        self.assertEqual(notifi(None, "next", "--pending"), "other:0")
        self.assertEqual(notifi(None, "next", "--seen"), "other:0")
        self.assertEqual(notifi(None, "next", "--pending"), "test:0")
        self.assertEqual(notifi(None, "next", "--pending"), "")
        self.assertEqual(notifi(None, "next", "--seen"), "other:0")
        self.assertEqual(notifi(None, "next", "--seen"), "test:0")

    @linux_only
    def test_go_runs_the_action_on_screen_or_else_goes_to_the_next(self):
        notifi(self.local, "show")
        close_notifications()
        hyprland(attach("other"))
        daemon["displayed"] = 1  # someone's notification, maybe not ours
        self.assertEqual(notifi(None, "go"), "")
        self.assertEqual(
            bus_calls("NotificationAction"), ["NotificationAction 0"]
        )
        self.assertEqual(read("dispatch.log"), "")
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Finished\tpending"
        )

        daemon["displayed"] = 0
        self.assertEqual(notifi(None, "go"), "test:0")
        self.assertEqual(client_sessions(), "test")
        self.assertEqual(len(bus_calls("NotificationAction")), 1)
        # Nor does it need the bus, or dunst on it.
        nowhere = f"unix:path={ROOT / 'none'}"
        out = notifi(None, "go", DBUS_SESSION_BUS_ADDRESS=nowhere)
        self.assertEqual(out, "test:0")
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Finished")

    @linux_only
    def test_the_focus_action_leaves_the_agent_seen(self):
        hyprland(attach("other"))
        notifi(self.local, "show", NOTIFI_TEST_ACTION="focus")
        until(lambda: notifi(None, "seen") == "test:0\tTask Finished")
        self.assertEqual(client_sessions(), "test")

        # So does one whose notification expires.
        notifi(self.local, "dismiss")
        notifi(
            self.local, "show", "--event", "aborted", NOTIFI_TEST_ACTION="focus"
        )
        until(lambda: notifi(None, "pending") == "test:0\tTask Aborted\tseen")

    @linux_only
    def test_an_agent_that_starts_is_running_until_it_stops(self):
        notifi(self.local, "show", "--event", "attention")
        (pid,) = showing()
        notifi(self.local, "start", "--app", "pi")  # answered
        self.assertFalse(alive(pid))
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")
        # Nothing to go to, and it is not waiting.
        self.assertEqual(notifi(None, "pending"), "")
        hyprland(attach("other"))
        self.assertEqual(notifi(None, "next"), "")
        self.assertEqual(client_sessions(), "other")

        # The one at work longest comes first.
        (record,) = STATE.glob("*.json")
        earlier = json.loads(record.read_text())
        record.write_text(
            json.dumps(earlier | {"since": earlier["since"] - 3900})
        )
        other = pane_of(self.local, "other:")
        notifi(self.local, "start", TMUX_PANE=other)
        self.assertEqual(notifi(None, "running"), "test:0\t1h05m\nother:0\t<1m")

        notifi(self.local, "show")
        self.assertEqual(notifi(None, "running"), "other:0\t<1m")
        close_notifications()
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Finished\tpending"
        )
        notifi(self.local, "start")
        self.assertEqual(notifi(None, "pending"), "")
        notifi(self.local, "dismiss")  # it exited
        self.assertEqual(notifi(None, "running"), "other:0\t<1m")

        notifi(self.local, "dismiss", TMUX_PANE=other)
        self.assertEqual(records(), [])
        self.assertEqual(notifi(None, "running"), "")

    @linux_only
    def test_next_running_goes_round_the_agents_at_work(self):
        hyprland(attach("test"))
        self.assertEqual(notifi(None, "next", "--running"), "")
        other = pane_of(self.local, "other:")
        notifi(self.local, "start")
        (record,) = STATE.glob("*.json")
        earlier = json.loads(record.read_text())
        record.write_text(json.dumps(earlier | {"since": earlier["since"] - 60}))
        notifi(self.local, "start", TMUX_PANE=other)
        notifi(self.local, "show", "--event", "error", TMUX_PANE=other)
        notifi(self.local, "start", TMUX_PANE=other)

        # The one at work longest first, then round them; they stay running.
        for title, session in (
            ("test:0", "test"),
            ("other:0", "other"),
            ("test:0", "test"),
        ):
            self.assertEqual(notifi(None, "next", "--running"), title)
            self.assertEqual(client_sessions(), session)
        self.assertEqual(notifi(None, "running"), "test:0\t1m\nother:0\t<1m")
        self.assertEqual(set(marks(self.local).values()), {"running"})
        # Stopped, it is no longer among them.
        notifi(self.local, "show", TMUX_PANE=other)
        self.assertEqual(notifi(None, "next", "--running"), "test:0")
        self.assertEqual(notifi(None, "next", "--running"), "test:0")

    def test_start_records_wherever_there_is_a_pane(self):
        notifi(None, "start", "--app", "claude")
        self.assertEqual(records(), [])
        # With no desktop to notify, too.
        notifi(self.remote, "start")
        tmux(self.local, "set-option", "-s", "@notifi-desktop", "off")
        notifi(self.local, "start")
        self.assertEqual(notifi(None, "running"), "test:0\t<1m\ntest:0\t<1m")
        self.assertEqual(marks(self.remote), {self.remote.pane_id: "running"})
        self.assertEqual(marks(self.local), {self.local.pane_id: "running"})
        notifi(self.remote, "dismiss")
        notifi(self.local, "dismiss")
        self.assertEqual(records(), [])

        # Outside tmux it still ends the notification.
        notifi(None, "show", "--app", "claude", "--event", "error")
        notifi(None, "start", "--app", "claude")
        self.assertEqual(showing(), [])
        self.assertEqual(records(), [])

    def test_a_tool_hook_starts_only_an_agent_that_stopped(self):
        after_tool = hook("PostToolUse")
        # Forgotten, or never on record: it stays that way.
        notifi(self.local, "start", "--hook", stdin=after_tool)
        self.assertEqual(records(), [])

        notifi(self.local, "start", "--hook", stdin=hook("UserPromptSubmit"))
        (record,) = records()
        notifi(self.local, "start", "--hook", stdin=after_tool)
        self.assertEqual(records(), [record])  # at work already

        # It asked, was answered, and went on.
        notifi(self.local, "show", "--event", "attention")
        notifi(self.local, "start", "--hook", stdin=after_tool)
        self.assertEqual(showing(), [])
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")
        # A prompt starts it anew.
        transcribe(said("user", "more"))
        notifi(self.local, "start", "--hook", stdin=hook("UserPromptSubmit"))
        (again,) = records()
        self.assertGreater(again["since"], record["since"])
        self.assertEqual(
            again["running"],
            {
                "transcript": str(TRANSCRIPT),
                "offset": TRANSCRIPT.stat().st_size,
            },
        )

    def test_an_agent_interrupted_at_work_is_seen_as_aborted(self):
        # The turn before was interrupted too, and its prompt is not
        # written yet when the hook runs.
        transcribe(said("user", "first"), said("user", INTERRUPTED))
        notifi(self.local, "start", "--hook", stdin=hook("UserPromptSubmit"))
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")
        transcribe(
            said("user", "second"),
            said("assistant", {"type": "tool_use", "id": "0", "name": "Read"}),
            said("user", {"type": "tool_result", "tool_use_id": "0"}),
            {"type": "api-request"},
        )
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")

        transcribe(said("user", INTERRUPTED), {"type": "system"})
        self.assertEqual(notifi(None, "running"), "")
        self.assertEqual(notifi(None, "pending"), "test:0\tTask Aborted\tseen")
        self.assertEqual(deliveries(), [])

        # During a tool, and with more before it than is read.
        notifi(self.local, "start", "--hook", stdin=hook("UserPromptSubmit"))
        transcribe(said("user", "x" * 100_000), *TOOL_INTERRUPTED)
        self.assertEqual(notifi(None, "running"), "")
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Aborted")

        # Without a transcript it runs until it says otherwise.
        notifi(self.local, "start")
        transcribe(said("user", INTERRUPTED))
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")

    def test_pi_killed_without_dismiss_leaves_a_live_shell(self):
        # Like Pi's execFile, the agent starts notifi directly. Kill only
        # the agent, not the pane, and leave another server's Pi alone.
        notifi(self.local, "start", "--app", "pi")
        server = self.remote
        env = base_env() | {
            "TMUX": f"{server.socket},{server.pid},0",
            "TMUX_PANE": server.pane_id,
        }
        with subprocess.Popen(
            ["/bin/sh", "-c", '"$0" start --app pi && read hold', NOTIFI],
            stdin=subprocess.PIPE,
            env=env,
        ) as agent:
            until(lambda: marks(server) == {server.pane_id: "running"})
            self.assertEqual(len(notifi(None, "running").splitlines()), 2)
            agent.kill()
        self.assertEqual(notifi(None, "running"), "test:0\t<1m")
        self.assertEqual(pane_of(server, "test:"), server.pane_id)
        self.assertEqual(marks(server), {})
        self.assertEqual(marks(self.local), {self.local.pane_id: "running"})
        self.assertEqual(len(records()), 1)

    def test_pi_pid_reuse_and_older_records(self):
        notifi(self.remote, "show", "--app", "pi")
        pending = "test:0\tTask Finished\tpending"
        self.assertEqual(notifi(None, "pending"), pending)
        (path,) = STATE.glob("*.json")
        record = json.loads(path.read_text())
        self.assertEqual(record["agent"]["pid"], os.getpid())
        self.assertTrue(record["agent"]["started"])
        record["agent"]["started"] = "earlier"
        path.write_text(json.dumps(record))
        self.assertEqual(notifi(None, "pending"), "")
        self.assertEqual(marks(self.remote), {})
        self.assertFalse(path.exists())

        del record["agent"]  # Written before Pi's process was recorded.
        path.write_text(json.dumps(record))
        self.assertEqual(notifi(None, "pending"), pending)

    def test_a_pane_that_died_is_no_longer_pending(self):
        tmux(self.local, "new-window", "-d", "-t", "test:", "/bin/sh")
        doomed = pane_of(self.local, "test:1")
        notifi(self.local, "show", TMUX_PANE=doomed)
        notifi(self.local, "show", "--event", "attention")
        close_notifications()
        self.assertEqual(
            notifi(None, "pending"),
            "test:1\tTask Finished\tpending\ntest:0\tNeeds Input\tpending",
        )
        tmux(self.local, "kill-window", "-t", "test:1")  # no dismiss
        self.assertEqual(
            notifi(None, "pending"), "test:0\tNeeds Input\tpending"
        )
        self.assertEqual(len(records()), 1)

        # A later tmux server on the same socket numbers its panes from %0
        # again, so the record of an earlier one must not pass for them.
        (record,) = STATE.glob("*.json")
        earlier = json.loads(record.read_text()) | {"server": "1"}
        record.write_text(json.dumps(earlier))
        self.assertEqual(notifi(None, "pending"), "")
        self.assertEqual(records(), [])

    @linux_only
    def test_a_notification_lost_with_its_daemon_is_pending(self):
        daemon["owner"] = ":1.5"
        notifi(self.local, "show")
        (pid,) = showing()
        self.assertEqual(notifi(None, "pending"), "")
        daemon["owner"] = ":1.6"  # dunst restarted
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Finished\tpending"
        )

        hyprland(attach("other"))
        self.assertEqual(notifi(None, "next"), "test:0")
        until(lambda: not alive(pid))  # the notify-send left behind
        self.assertEqual(bus_calls("CloseNotification"), [])
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Finished")

    @linux_only
    def test_each_pane_says_what_its_agent_is(self):
        pane = self.local.pane_id
        notifi(self.local, "start")
        self.assertEqual(marks(self.local), {pane: "running"})
        notifi(self.local, "show")
        self.assertEqual(marks(self.local), {pane: "pending"})  # notified
        close_notifications()
        self.assertEqual(marks(self.local), {pane: "pending"})
        hyprland(attach("other"))
        notifi(None, "next")
        self.assertEqual(marks(self.local), {pane: "seen"})
        notifi(self.local, "show", "--event", "aborted")
        self.assertEqual(marks(self.local), {pane: "pending"})
        close_notifications()  # or it expired
        self.assertEqual(marks(self.local), {pane: "seen"})
        notifi(self.local, "dismiss")
        self.assertEqual(marks(self.local), {})

        # Interrupted at work, it is seen once something reads the records.
        notifi(self.local, "start", "--hook", stdin=hook("UserPromptSubmit"))
        transcribe(said("user", INTERRUPTED))
        self.assertEqual(marks(self.local), {pane: "running"})
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Aborted")
        self.assertEqual(marks(self.local), {pane: "seen"})
        notifi(self.local, "dismiss")
        self.assertEqual(marks(self.local), {})

        # A notification that failed leaves nothing, on the pane either.
        failing = ROOT / "failing"
        failing.mkdir(exist_ok=True)
        (failing / "notify-send").write_text("#!/bin/sh\nexit 1\n")
        (failing / "notify-send").chmod(0o755)
        env = base_env()
        env |= {"TMUX": f"{self.local.socket},{self.local.pid},0"}
        env |= {"TMUX_PANE": pane, "PATH": f"{failing}:{env['PATH']}"}
        done = subprocess.run(
            [str(NOTIFI), "show", "--force"],
            env=env,
            capture_output=True,
            check=False,
        )
        self.assertEqual(done.returncode, 1)
        self.assertIn(b"failed", done.stderr)
        self.assertEqual(marks(self.local), {})

    def test_next_in_tmux_goes_round_its_server_with_no_desktop(self):
        tmux(self.remote, "new-session", "-d", "-s", "other", "/bin/sh")
        self.addCleanup(tmux, self.remote, "kill-session", "-t", "other")
        pane, other = self.remote.pane_id, pane_of(self.remote, "other:")
        notifi(self.remote, "show", "--event", "error", TMUX_PANE=other)
        notifi(self.remote, "show")
        tmux(self.remote, "split-window", "-d", "-t", "other:0", "/bin/sh")
        notifi(
            self.remote, "start", TMUX_PANE=pane_of(self.remote, "other:0.1")
        )
        # Another server's agent is not for this one's key.
        notifi(self.local, "show", "--event", "error")
        close_notifications()

        attach("test", self.remote)
        # As a key bind runs it: with the session of the client, and
        # nothing printed, which tmux would show over the pane.
        self.assertEqual(notifi(self.remote, "next", "--tmux"), "")
        self.assertEqual(client_sessions(self.remote), "other")
        active = "#{pane_id}"
        self.assertEqual(
            tmux(self.remote, "display-message", "-p", "-t", "other:", active),
            other,
        )
        self.assertEqual(marks(self.remote)[other], "seen")
        self.assertEqual(marks(self.remote)[pane], "pending")
        notifi(self.remote, "next", "--tmux")
        self.assertEqual(client_sessions(self.remote), "test")
        # Round the seen ones, and never to the one at work.
        for session in ("other", "test", "other"):
            notifi(self.remote, "next", "--tmux")
            self.assertEqual(client_sessions(self.remote), session)
        self.assertEqual(
            notifi(None, "pending"),
            "test:0\tTask Failed\tpending\ntest:0\tTask Finished\tseen\n"
            "other:0\tTask Failed\tseen",
        )
        self.assertEqual(notifi(None, "running"), "other:0\t<1m")
        self.assertEqual(read("dispatch.log"), "")
        self.assertEqual(read("ghostty.log"), "")

        # With none it says so, in tmux.
        notifi(self.remote, "dismiss")
        notifi(self.remote, "dismiss", TMUX_PANE=other)
        self.assertEqual(notifi(self.remote, "next", "--tmux"), "")
        self.assertEqual(client_sessions(self.remote), "other")
        self.assertIn("No agent waiting", tmux(self.remote, "show-messages"))
        self.assertEqual(
            notifi(None, "pending"), "test:0\tTask Failed\tpending"
        )

    @linux_only
    def test_next_in_tmux_takes_an_agent_from_its_notification(self):
        notifi(self.local, "show")
        (sender,) = showing()
        attach("other")
        notifi(self.local, "next", "--tmux", TMUX=self.key("other"))
        self.assertEqual(client_sessions(), "test")
        until(lambda: not alive(sender))
        self.assertEqual(showing(), [])
        self.assertEqual(notifi(None, "seen"), "test:0\tTask Finished")
        self.assertEqual(read("dispatch.log"), "")

    def key(self, session: str) -> str:
        """$TMUX as a key bind of the local server has it, on a session."""
        number = tmux(
            self.local,
            "display-message",
            "-p",
            "-t",
            f"{session}:",
            "#{session_id}",
        )
        return f"{self.local.socket},{self.local.pid},{number.lstrip('$')}"

    def test_native_tree_filters_and_visits_only_the_chosen_agent(self):
        server = self.remote
        # Load just the real agent bindings, not desktop hooks or user settings.
        repo = CRATE.parents[1]
        tmux(server, "source-file", str(repo / "tmux/agents.conf"))
        palette = (repo / "theme/templates/tmux/colors.conf").read_text()
        config = [line for line in palette.splitlines() if "@agent-" in line]
        config = "\n".join(config) + "\n"
        for color in ("fg_muted", "warning", "fg_dim", "fg_max"):
            config = config.replace("{{" + color + "}}", "red")
        path = ROOT / "tree.conf"
        path.write_text(config)
        tmux(server, "source-file", str(path))
        tmux(server, "new-session", "-ds", "work", "/bin/sh")
        self.addCleanup(tmux, server, "kill-session", "-t", "work")
        # A shell is active in the window, not either agent.
        for _ in range(2):
            tmux(server, "split-window", "-d", "-t", "work:0", "/bin/sh")
        pending = pane_of(server, "work:0.1")
        running = pane_of(server, "work:0.2")
        tmux(server, "rename-window", "-t", "work:0", "build")
        tmux(server, "select-pane", "-t", pending, "-T", "π - work")
        tmux(server, "select-pane", "-t", running, "-T", "Review")
        notifi(server, "show", "--app", "pi", TMUX_PANE=pending)
        notifi(server, "start", "--app", "claude", TMUX_PANE=running)
        notifi(self.local, "start")
        output = LOGS / "client"
        with output.open("wb") as stream:
            attach("test", server, stdout=stream)

        def keys(*keys):
            tmux(server, "send-keys", "-K", *keys)

        def table():
            return tmux(server, "list-clients", "-F", "#{client_key_table}")

        def tree(*binding):
            if binding:
                keys(*binding)
            until(lambda: table() == "agents")
            # Changing key tables can redraw the old view before the new
            # tree opens. Ask the client for a fresh frame once it's ready.
            before = output.stat().st_size
            tmux(server, "refresh-client")
            screen = lambda: output.read_bytes()[before:].decode(
                errors="ignore"
            )
            until(lambda: "view: preview" in screen())
            return screen().split("view: preview")[0]

        def borders():
            return set(
                tmux(
                    server, "list-panes", "-a", "-F", "#{pane-border-status}"
                ).split()
            )

        def close():
            keys("q")
            until(lambda: table() == "root")
            self.assertFalse(tmux(server, "list-panes", "-F", "#{pane_mode}"))
            until(lambda: borders() == {"off"})

        keys("C-b", "S")
        until(lambda: "No seen agents" in tmux(server, "show-messages"))
        screen = tree("C-b", "g")
        # The views head the tree once, in the pane's top border.
        self.assertEqual(screen.count("[All]"), 1)
        self.assertEqual(borders(), {"off", "top"})
        self.assertIn("Running   Pending   Seen", screen)
        self.assertIn("work", screen)
        self.assertIn("󰂞", screen)
        self.assertIn("󰒓", screen)
        self.assertNotIn("(2)", screen)  # no shell-only session
        self.assertIn("build", screen)
        self.assertNotIn("pi", screen)
        self.assertNotIn("claude", screen)
        screen = tree("j", "l")
        self.assertIn('pi: "π - work"', screen)
        self.assertIn('claude: "Review"', screen)
        keys("/", "a", "r", "p", "s")
        until(lambda: "(search) arps" in output.read_text(errors="ignore"))
        keys("Enter")
        keys("/", "c")
        until(lambda: "(search) c" in output.read_text(errors="ignore"))
        keys("Escape")
        # The switch itself must redraw the views, without the explicit
        # refresh that tree() uses to inspect the rows.
        before = output.stat().st_size
        keys("r")
        until(lambda: b"[Running]" in output.read_bytes()[before:])
        screen = tree()
        self.assertIn("build", screen)
        self.assertIn("󰒓", screen)
        self.assertNotIn("󰂞", screen)
        # Empty view: report it but keep the running tree usable.
        before = output.stat().st_size
        keys("s")
        until(lambda: b"No seen agents" in output.read_bytes()[before:])
        self.assertIn("[Running]", tree())
        screen = tree("c")
        self.assertIn("[All]", screen)
        self.assertIn("󰒓", screen)
        self.assertIn("󰂞", screen)
        self.assertNotIn("(2)", screen)
        screen = tree("p")
        self.assertIn("[Pending]", screen)
        self.assertIn("build", screen)
        self.assertIn("󰂞", screen)
        self.assertNotIn("󰒓", screen)
        self.assertEqual(marks(server)[pending], "pending")
        keys("1")
        until(lambda: marks(server).get(pending) == "seen")
        self.assertEqual(client_sessions(server), "work")
        self.assertEqual(pane_of(server, "work:"), pending)
        self.assertEqual(marks(server)[running], "running")
        self.assertEqual(table(), "root")
        until(lambda: borders() == {"off"})  # left by a row shortcut
        tree("C-b", "g")
        screen = tree("s")
        self.assertIn("[Seen]", screen)
        self.assertIn("󱉲", screen)
        self.assertNotIn("󰒓", screen)
        self.assertIn("[All]", tree("a"))
        close()

        # The selected agent finishes during preview. Enter must still
        # take that pane, even with a different seen agent in the window.
        tree("C-b", "R")
        notifi(server, "show", "--app", "claude", TMUX_PANE=running)
        keys("1")
        until(lambda: pane_of(server, "work:") == running)
        self.assertEqual(marks(server)[running], "seen")

        # Neither the ordinary trees nor the underlying shell uses these
        # tables, even after leaving the agent tree by a row shortcut.
        for binding in ("s", "w"):
            keys("C-b", binding)
            self.assertEqual(table(), "root")
            keys("a", "r", "p", "s")
            self.assertEqual(table(), "root")
            close()
        # A second client can close the tree without using our key table.
        tree("C-b", "g")
        tmux(server, "send-keys", "q")
        keys("a", "r", "p", "s")
        until(lambda: "arps" in tmux(server, "capture-pane", "-p"))
        self.assertEqual(table(), "root")

    def test_pi_reload_and_replacement_in_the_picker(self):
        pi = shutil.which("pi")
        if not pi or not shutil.which("node"):
            self.skipTest("needs Pi and Node.js")
        server = self.remote
        packages = CRATE.parents[1] / "pi/picosystem"
        mock = packages / "delegate/test/fixtures/mock-provider.ts"
        agent = ROOT / "agent"
        (agent / "agents").mkdir(parents=True)
        (agent / "agents/mock.md").write_text(
            "---\nname: mock\ndescription: Offline test\ntools: read\n"
            f"extensions: [{json.dumps(str(mock))}]\n---\nTest worker.\n"
        )
        # Delegate first: disposing a worker must not announce a normal stop
        # before Notifi's own shutdown handler runs.
        (agent / "settings.json").write_text(json.dumps({
            "packages": [str(packages / name) for name in ("delegate", "notifi")]
        }))
        wrapper = BIN / "notifi"
        wrapper.write_text(
            '#!/bin/sh\necho "$1" >> "$NOTIFI_TEST_DIR/calls"\n'
            f'exec "{NOTIFI}" "$@"\n'
        )
        wrapper.chmod(0o755)
        self.addCleanup(wrapper.unlink)
        tmux(
            server, "new-session", "-ds", "idle", "-c", str(ROOT),
            "-x", "140", "-y", "40", pi, "--offline", "--no-session",
            "--no-mcp", "--no-approve",
            "--agent-dir", str(agent), "-e", str(mock), "--model", "subagent-test/mock",
        )
        self.addCleanup(tmux, server, "kill-session", "-t", "idle")
        pane = pane_of(server, "idle:")
        attach("test", server)

        def screen():
            return tmux(server, "capture-pane", "-pt", pane)

        def command(text):
            tmux(server, "send-keys", "-t", pane, text, "Enter")

        def replace(text):
            count = read("calls").count("register-pi")
            # The new extension registers before the editor regains focus.
            ready = "Reloaded keybindings" if text == "/reload" else "New session started"
            self.assertNotIn(ready, screen())
            command(text)
            until(lambda: read("calls").count("register-pi") > count and ready in screen(), 10)

        until(lambda: "mock" in screen() and "register-pi" in read("calls"), 10)
        # Use a fresh chat for each case so a previous reload confirmation
        # cannot satisfy the next wait.
        for status in ("pending", "seen"):
            command("hello")
            until(lambda: marks(server).get(pane) == "pending", 10)
            if status == "seen":
                notifi(server, "pick", "pending")
                tmux(server, "send-keys", "-K", "Enter")
                until(lambda: marks(server).get(pane) == "seen")
            before = records()
            replace("/reload")
            self.assertEqual(records(), before)
            self.assertEqual(marks(server), {pane: status})
            replace("/new")
            self.assertEqual(records(), [])

        command("IDLE_HANG")
        until(lambda: "Mock turn settled" in screen(), 10)
        self.assertIn("Tool said: Started", screen())
        self.assertEqual(marks(server), {pane: "running"})
        replace("/reload")
        self.assertEqual(records(), [])
        self.assertEqual(read("calls").splitlines().count("show"), 2)
        mode = ("list-panes", "-t", "idle:", "-F", "#{pane_mode}")
        notifi(server, "pick")
        self.assertEqual(tmux(server, *mode), "tree-mode")
        tmux(server, "send-keys", "-K", "q")
        tmux(server, "set-option", "-p", "-t", pane, "remain-on-exit", "on")
        command("/quit")
        info = ("display-message", "-p", "-t", pane)
        until(lambda: tmux(server, *info, "#{pane_dead}") == "1", 10)
        tmux(server, "respawn-pane", "-t", pane, "node", "-e", "setTimeout(() => {}, 60000)")
        until(lambda: tmux(server, *info, "#{pane_current_command}") == "node")
        self.assertTrue(tmux(server, *info, "#{@notifi-pi}"))
        tmux(server, "select-pane", "-t", pane, "-T", "π - stale")
        notifi(server, "pick")
        self.assertEqual(tmux(server, *mode), "")

    def test_tree_detects_idle_harness_and_reconciles_interrupts(self):
        server = self.remote
        idle = BIN / "pi"
        # macOS reports the target of a symlink to sleep. Copy our own
        # binary as pi and let it wait for hook input on the empty pty.
        shutil.copy(NOTIFI, idle)
        self.addCleanup(idle.unlink)
        tmux(server, "new-session", "-ds", "idle", str(idle), "start", "--hook")
        self.addCleanup(tmux, server, "kill-session", "-t", "idle")
        attach("test", server)
        until(
            lambda: (
                tmux(
                    server,
                    "display-message",
                    "-p",
                    "-t",
                    "idle:",
                    "#{pane_current_command}",
                )
                == "pi"
            )
        )
        notifi(server, "pick")
        self.assertEqual(
            tmux(server, "list-panes", "-F", "#{pane_mode}"), "tree-mode"
        )
        tmux(server, "send-keys", "-K", "Enter")
        until(lambda: client_sessions(server) == "idle")
        self.assertEqual(marks(server), {})
        notifi(server, "start", "--hook", stdin=hook("UserPromptSubmit"))
        transcribe(said("user", INTERRUPTED))
        notifi(server, "pick", "running")
        self.assertEqual(marks(server), {server.pane_id: "seen"})
        self.assertIn("No running agents", tmux(server, "show-messages"))

    def test_usage_errors_never_exit_with_status_2(self):
        # Claude Code treats exit status 2 from a hook as "block".
        for args in (
            [],
            ["bogus"],
            ["show", "--event", "nope"],
            ["show", "--event"],
            ["show", "--bogus"],
            ["show", "extra"],
            ["next", "--hook"],
            ["start", "--event", "error"],
            ["running", "--hook"],
            ["pending", "--waybar"],
            ["dismiss", "--focused"],
            ["pick", "bogus"],
            ["seen", "--app", "pi"],
        ):
            done = subprocess.run(
                [str(NOTIFI), *args], env=base_env(), capture_output=True
            )
            self.assertEqual(done.returncode, 1, args)
            self.assertIn(b"notifi", done.stderr, args)
        self.assertEqual(deliveries(), [])
        self.assertIn("notifi show", notifi(None, "--help"))


if __name__ == "__main__":
    unittest.main()
