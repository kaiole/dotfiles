# Return to an agent on Hyprland

[notifi](../../README.md) needs `notify-send` (libnotify), tmux, Ghostty,
Hyprland and a notification daemon with actions. The desktop shortcuts are
in [keybindings.lua](../../../../hypr/config/keybindings.lua).

| Shortcut | Result |
| --- | --- |
| **Super+N** | `dunstctl close` closes the notification, not the agent. A normal off-screen stop stays pending. |
| **Super+Y** | `notifi go` runs the top notification's action. With none displayed, jump to the next waiting agent. |
| **Super+Shift+Y** | `notifi next --running` cycles through agents at work without marking them seen. |

**Super+Y** acts on whatever dunst shows, even a non-agent notification.
For an agent that's **Focus**, also available by [left or middle click](../../../../dunst/dunstrc).
Right click just closes it. [`go`](../../src/agents.rs) asks [dunst over the
session bus](../../src/dbus.rs) as `dunstctl action` would. Without dunst's
display count (including with another daemon), it falls back to `next`.

## Jump without a notification

Desktop `next` uses the [same order as prefix y](tmux.md#jump-to-the-next-agent)
across **all** servers, but skips agents whose Linux notifications are still
up. `next --pending` and `next --seen` restrict that order to one state.
`next --running` visits unvisited running agents longest at work first, then
cycles from the least recently visited. Only `visited` changes, not the start
time or running status. There are no persistent counters.

## Why did it stay quiet or focus that window?

Check [delivery policy](lifecycle.md#desktop-delivery-over-ssh) and the
[event](lifecycle.md#events) first. [Visibility](../../src/desktop.rs) here
doesn't require keyboard focus. A client must show the pane's tmux window
inside a mapped, non-hidden Hyprland window on a workspace visible on **any**
monitor. Special workspaces count. A stop suppressed by that check is seen.

Focus resolves the pane and clients **at action time**, not when the alert
was sent. It selects the window and pane in tmux, prefers an attached client
already on the session, then the most recently active one, switches sessions
if needed and focuses the client's Hyprland window. If no client lives in a
Hyprland window, it opens Ghostty attached to the session.

- Clients match windows by process ancestry. Single-instance Ghostty can
  serve several windows from one process, so Focus picks the most recently
  focused match.
- A tmux server can outlive Hyprland. [Instance discovery](../../src/hyprland.rs)
  uses the inherited `HYPRLAND_INSTANCE_SIGNATURE` only while that instance
  is alive; otherwise it uses the newest live one.

## Closing, expiry and daemon restarts

[`show`](../../src/show.rs) starts `notify-send --print-id --wait` with
`--action=focus=Focus` in tmux. It waits for an ID, records a `toast` and
returns to the hook. **If sending fails before an ID arrives**, the current
Linux implementation clears the pane mark and keeps no stop record. This is
an exception to tracking every stop, unlike [macOS](macos.md) or delivery
blocked by policy.

A detached waiter reads the action when `notify-send` exits. For the same
sender it removes `toast`, making the record available to `pending` and
`next`. It marks the stop seen if Focus ran, the window was visible at
close, or the event expires. `aborted` expires after five seconds: timeout
and manual close look alike to `notify-send`, and you were there to abort.

[`dismiss` and replacement](../../src/agents.rs) stop the sender and ask
the daemon to close the ID. [Sender identity](../../src/state.rs) includes
PID and start time to avoid signalling a reused PID. Notification IDs also
restart with dunst, so close only an ID from the same daemon bus owner.
If dunst dies, a lingering sender no longer hides the agent from `next`.

## Verify

[Run the suite](../../README.md#tests) on Linux. In [test_notifi.py](../../test_notifi.py),
`-k go_runs` checks the two Super+Y paths. `-k hyprland_restart` and
`-k lost_with_its_daemon` cover restarts.

For a live check, run `/notifi test` in Pi in tmux, switch away from its
workspace, close with **Super+N** and check **prefix P** without selecting
the agent. Quit the tree and press **Super+Y** with no notification up.
It should visit the oldest pending agent; after visiting the test pane,
find it under **prefix S**.
