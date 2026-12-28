# notifi

Find the Pi or Claude Code pane that needs you. In tmux, press **Ctrl+Space y**
to jump to the next waiting agent or **Ctrl+Space g** to choose one. A desktop
notification is another way back to the same pane, not the waiting list:
closing it doesn't forget the agent.

| I want to… | Start here |
| --- | --- |
| Understand why an agent is running, pending, seen or missing | [Prompts, stops, interruptions and exits](docs/features/lifecycle.md) · [Claude hooks](docs/features/lifecycle.md#claude-code) · [Pi and `/notifi`](docs/features/lifecycle.md#pi) |
| Find an agent, filter the tree or jump to the next one over SSH | [In tmux](docs/features/tmux.md) · [Desktop delivery over SSH](docs/features/lifecycle.md#desktop-delivery-over-ssh) |
| Close a notification, focus its pane or cycle through agents with Super+Y | [On Hyprland](docs/features/hyprland.md) |
| Allow banners or bring Ghostty forward from Notification Center | [On macOS](docs/features/macos.md) |
| Build, script or change notifi | [Editing rules](AGENTS.md) · [Requirements](#requirements) · [Commands](#commands) · [Tests](#tests) · [Speed](docs/features/speed.md) |

## Requirements

[The installer](../install) builds the Rust CLI and links `target/release/notifi`
as `~/.local/bin/notifi` on Linux and macOS. Use Cargo (Rust 1.98 here) and,
on Linux, glibc's static library (included in Arch's `glibc`). For a manual
build, run `cargo build --release --locked` **from `scripts/notifi/`** so
Cargo reads the [linker settings](.cargo/config.toml).

The tree uses tmux 3.8's `run-shell` arguments and pane options. Desktop
requirements and first-use checks are on the platform pages above.

## Commands

[The CLI](src/main.rs) lists its options with `notifi --help`. Exit status is
0 or 1, **never 2**: Claude Code reads 2 from a hook as “block this”.

```sh
notifi start [--app NAME] [--hook]
notifi show [--event EVENT] [--app NAME] [--force] [-v]
notifi dismiss [--app NAME]
notifi register-pi
notifi status
```

The [hooks](docs/features/lifecycle.md) use `start` to record work, `show` to
replace it with a stop, and `dismiss` to forget the pane on exit. `--hook`
reads Claude hook JSON on stdin. `--app` names the harness (default `agent`).
Outside tmux it's the title too: there's no pane to track or Focus action;
Linux keys plain notifications by app. `register-pi` identifies idle Pi panes
for the [tree](docs/features/tmux.md#which-panes-appear).

`status` reports whether desktop delivery is [allowed or blocked](docs/features/lifecycle.md#desktop-delivery-over-ssh),
not whether the desktop works. `show` waits for submission, not for a click.
`--force` bypasses the visibility check, not the SSH policy or macOS's silent
interruptions. See [events](docs/features/lifecycle.md#events) for defaults.
`show` is quiet on success unless `-v` prints the outcome:

| Outcome | Meaning |
| --- | --- |
| `sent` | Submitted, not necessarily seen |
| `visible` | Already in view; marked seen without notifying |
| `kept` | Recorded in tmux only (desktop blocked or macOS interruption) |
| `blocked` | Outside tmux and desktop delivery blocked |
| `skipped` | Silent macOS interruption outside tmux |
| `failed: <why>` | `notify-send` or `Notifi.app` failed; also on stderr, exit 1 |

```sh
notifi pending
notifi seen
notifi running
notifi pick [running | pending | seen]
notifi next [--tmux | --running | --pending | --seen]
notifi go
```

The lists work from anywhere, across servers. Each line starts with
`<session>:<window index>`; fields are tab-separated.

- `pending` includes **both** pending and seen agents, in [jump order](docs/features/tmux.md#jump-to-the-next-agent).
  The next fields are event text and `pending` or `seen`. Like desktop `next`,
  it skips live Linux notifications; the tmux keys include them.
- `seen` lists just the seen rows, without the last field.
- `running` shows elapsed time (`<1m`, `12m`, `1h05m`), longest running first.

`pick` and `next --tmux` are for [tmux bindings](docs/features/tmux.md) on
one server. `go` and the other `next` forms navigate [Hyprland](docs/features/hyprland.md)
across servers. Desktop `next` prints the selected title or nothing if none.

## Tests

The Python suite **rebuilds the linked release binary** and Cargo can
download dependencies. With a populated cache set `CARGO_NET_OFFLINE=true`
to forbid downloads. For isolated adapter tests only, use the second command.

From the repo root:

```sh
python3 scripts/notifi/test_notifi.py
(cd pi/picosystem/notifi && npm test)
```

[The integration suite](test_notifi.py) runs
shared tests and the current platform's desktop cases. Append `-k <substring>`
to the Python command to select matching tests. The suite uses disposable
tmux servers with real attached clients (needs `script`), stubs for
`Notifi.app`, `osascript`, `notify-send` and `ghostty`, and test sockets for
Hyprland and the session bus. Nothing reaches the desktop. On macOS it also
type-checks Swift and compiles the Ghostty script.

With Pi and Node installed the suite also runs the real Pi TUI with an
offline mock provider and temporary agent directory for reload, replacement,
worker cancellation and idle discovery. The second command runs the separate
[Pi adapter tests](../../pi/picosystem/notifi/test/notifi.test.ts).

## Speed

Before adding a process or waiting for one, read the [latency measurements
and constraints](docs/features/speed.md). The Super+Y path is sensitive
even to a single extra tmux client.
