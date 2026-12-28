# Find an agent in tmux

[notifi](../../README.md) works on the current tmux server, even
[over SSH](lifecycle.md#desktop-delivery-over-ssh). The prefix here is
**Ctrl+Space**. [tmux.conf](../../../../tmux/tmux.conf) loads the
[agent bindings](../../../../tmux/agents.conf).

| Binding | Command | Where it takes you |
| --- | --- | --- |
| **prefix y** | `notifi next --tmux` | Next waiting agent |
| **prefix g** | `notifi pick` | All agents, including idle Pi and Claude panes before their first prompt |
| **prefix R** | `notifi pick running` | 󰒓 Running |
| **prefix P** | `notifi pick pending` | 󰂞 Pending, including those still notifying |
| **prefix S** | `notifi pick seen` | 󱉲 Seen |

## Jump to the next agent

**prefix y** visits pending agents longest wait first, then cycles through
seen agents, least recently seen first. A visit closes the notification and
marks the stopped agent seen. Running agents aren't waiting. With nothing
waiting, `next --tmux` prints nothing over the pane; the client status line
says “No agent waiting”.

These commands use the server and session in the binding's `$TMUX` and
switch the client in tmux without focusing a desktop window. `pick` needs
an attached client. [Desktop navigation](hyprland.md) instead looks across
servers. See [`stopped`, `next_here` and `visit`](../../src/agents.rs) for
the ordering, selection and status update.

## Browse without marking anything seen

The picker uses native `choose-tree`, like **prefix w**. Window rows show
the window name and matching agents' status icons.

- **a/r/p/s** switch between all, running, pending and seen without a
  prefix. **c** resets to all agents, not every pane on the server. The top
  border brackets the active view and disappears when the tree closes.
  Each switch opens a fresh tree. If nothing matches, a message appears and
  both the current tree and its highlighted view stay put.
- Move with **j/k**. **l** or **Right** expands a window to show each pane's
  icon, harness and title. **/** then **n** searches and expands matches.
  In search, filter and command prompts, the letters are text; **Enter**
  accepts, **Escape** cancels.
- **q** cancels. Previewing doesn't count as a visit. **Enter** or a row
  shortcut visits the agent (first match on a parent row, never a sibling
  shell). Running and idle panes keep their status. **`x` kills the tmux
  target**; it doesn't just clear a status.

The bindings rearm one-key tables only on the browsing client. Don't bind
letters globally: ordinary trees and shells need their own keys. In the agent
tree `r` replaces reverse sort and `c` avoids clearing the pane-ID filter.
The `pane-mode-changed` hook removes the temporary border on exit.

## Which panes appear

[The picker](../../src/pick.rs) takes a snapshot of matching pane IDs and
passes a filter and row format to tmux, then exits. No record lock is held
while browsing. Empty filters need special handling: `choose-tree` would
otherwise show the whole server. On selection `notifi visit` matches the
session, window or pane against those IDs and live agents, rereading their
[records](lifecycle.md#stale-agents-and-missing-icons). An agent that
finished during preview is still the target and now becomes seen.

- With a record, the hook's `--app` identifies the harness even if a tool
  has the tty. Icons read `@notifi`; edit the [theme template](../../../../theme/templates/tmux/colors.conf),
  not generated `colors.conf`.
- Without a record, the all view recognizes foreground `pi` and `claude`.
  If tmux reports `node`, [the tmux adapter](../../src/tmux.rs) checks the
  PID and start time saved in `@notifi-pi` by [Pi](lifecycle.md#pi). A stale
  option or title mustn't turn the next Node program into a Pi agent.

## Verify

[Run the integration suite](../../README.md#tests). In [test_notifi.py](../../test_notifi.py),
`-k native_tree` sends keys to an attached client on a disposable SSH-started
server with the real bindings and icon format. It checks prompts, empty views,
border cleanup, restoring normal keys and a stop during preview. `-k next_in_tmux`
checks ordering and isolation; `-k tree_detects` checks discovery before a
first prompt and after interruption.
