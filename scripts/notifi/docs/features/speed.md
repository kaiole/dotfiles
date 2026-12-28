# Process and latency budget

Read this before adding a process or waiting for one. Super+Y runs this
command, so how long it takes is felt. Earlier medians of 40 runs with two
agents waiting, timed from just before the process is started:

| What | Takes |
| --- | --- |
| Super+Y's bind (`sh -c 'notifi go'`) until Hyprland is told the window | 3.5 ms |
| The same until the command has exited | 5.3 ms |
| Super+Y's bind with nothing waiting | 1.5 ms |
| `notifi next` until Hyprland is told the window | 2.4 ms |
| `notifi start --hook` after a tool (running already, or no record) | 0.5 ms |
| `notifi start --hook` for a prompt | 4.3 ms |

On a prompt, `start` waits for tmux to mark the pane running. No key waits
for it, nor does Claude, whose notifi prompt hook is `async`. The
Python script this replaced took 40 ms for the first row. Of the 3.5 ms,
0.9 is the shell that Hyprland starts every `exec` bind through (`/bin/sh`,
bash here), 0.35 is notifi starting, which is what `/usr/bin/true` takes,
and the rest is one tmux listing its server's panes and clients. tmux takes
1.1 ms to start before it asks the server anything, so that and the shell
are the floor: 2 of the 3.5 ms.

Keep these constraints when changing the key bindings or CLI:

- **Ask directly instead of spawning a command.** A process costs 0.4 ms
  before it does anything. [Hyprland's socket](../../src/hyprland.rs) answers in
  0.5 ms where `hyprctl` takes 4; a connection to the [session bus](../../src/dbus.rs)
  and a question to dunst take 0.2 ms where `dunstctl` and `gdbus` take 5.
  tmux is the exception: its client protocol is private to each version.
- **Don't wait for tmux unnecessarily.** Start [tmux](../../src/tmux.rs) first;
  read the records, Hyprland and dunst while it runs. A marker line ends
  the answer so [the reader](../../src/run.rs) needn't wait for tmux to exit.
- **The tmux that answered also switches the pane.** It is started with
  `source-file -` as its last command, so after answering it reads commands
  from its input; `select-window`, `select-pane` and `switch-client` reach
  the server 0.3 ms after they are written there, instead of the 1.6 ms a
  second tmux takes. Hyprland is told the window right after, and the record
  is updated while the tmux server redraws (1 to 2 ms).
- **Link statically on Linux** ([Cargo config](../../.cargo/config.toml)): with
  a dynamic loader notifi takes 0.57 ms to start instead of 0.35.
- **Bus calls never start a daemon** (the no-auto-start flag): with no
  dunst running nothing is on screen, and a key must not wait for one to
  start.

Telling each pane its agent's state (`@notifi`) left the keys as they were
and cost the hooks one tmux command. Against the binary from before it,
medians of 40, old and new by turns:

| What | Before | After |
| --- | --- | --- |
| Super+Y's bind until Hyprland is told the window | 3.2 ms | 3.2 ms |
| `notifi next` until Hyprland is told the window | 2.2 ms | 2.2 ms |
| `notifi start --hook` for a prompt, on the live server | 5.2 ms | 5.2 ms |
| `notifi show`, notification sent, on the live server | 6.5 ms | 7.3 ms |
| `notifi dismiss`, on the live server | 3.0 ms | 5.2 ms |

The first two were timed in the [tests' harness](../../test_notifi.py), which
answers for Hyprland; the last three against the tmux server in use, a busier
one, with the records elsewhere and a stub for `notify-send`. `show` reuses
the tmux process that looked up the pane to update its status. In the
harness that added 0.4 ms instead of 3 ms for a separate process. `start`
and `dismiss` have no such process to reuse. They start one and wait for
it so a later status update can't overtake it. `dismiss` is the one notifi
hook Claude waits for, once, as it exits.

The tmux next binding in the harness:

| What | Takes |
| --- | --- |
| `notifi next --tmux` until it has exited | 2.9 ms |
| The same with nothing waiting | 2.5 ms |

`run-shell` starts these commands through the server's `default-shell`,
1 ms for zsh here.

Reading `source-file -` from standard input is not in tmux's manual, though
`load-buffer -` is, which reads the same way. The tests go through it, so
they fail on a tmux that stops doing it.
