# When does an agent need me?

[notifi](../../README.md) tracks one agent per tmux pane. A prompt starts a
turn, a question or result stops it, and a visit acknowledges the stop.
Only a stopped agent is waiting; **seen** still means waiting.

| What happened | Hook command or action | What the tree shows |
| --- | --- | --- |
| Sent a prompt or resumed work | `start` closes the previous notification | Running |
| Finished, failed or needs input | `show` replaces the previous stop, even if this one is silent | Pending until seen; a stop suppressed because it's in view is seen immediately |
| Visited via [tmux](tmux.md), [Focus](hyprland.md) or a [banner](macos.md) | If stopped, close the notification and timestamp the visit | Seen if stopped; still running if at work |
| Agent exited | `dismiss` closes the notification and removes the record, a no-op if absent | No status |

Ordinary tmux navigation doesn't acknowledge anything. A notification's
lifetime is separate: closing it off screen normally leaves the agent
pending. See the platform pages for visibility, expiry and click behavior.

## Events

The notification title is `<session>:<window index>` (e.g. `work:2`).
[The `EVENTS` table](../../src/agents.rs) defines the text; there's no config
file. Urgency and expiry below are for Hyprland.

| `show --event` | Text | Urgency | Expires | Desktop behavior |
| --- | --- | --- | --- | --- |
| `finished` (default) | Task Finished | normal | never | Skip in view |
| `attention` | Needs Input | normal | never | Skip in view |
| `error` | Task Failed | critical | never | Notify even in view |
| `aborted` | Task Aborted | critical | 5 s | Notify even in view on Hyprland; silent and seen on macOS |

Pi reports interruptions itself. Claude interruptions are inferred, never
sent as desktop notifications. See [`show -v` outcomes](../../README.md#commands)
if a notification is missing.

## Desktop delivery over SSH

Check `notifi status` inside the pane. By default, a tmux server started
over SSH is **blocked** from notifying the local desktop. [Delivery policy](../../src/show.rs)
checks `SSH_CONNECTION`, `SSH_TTY` or `SSH_CLIENT` in the **server's global
environment**, not the agent's: the agent can retain stale values after a
reattach. Outside tmux the process environment decides. Override per server;
the next `show` reads the change:

```sh
tmux set-option -s @notifi-desktop on    # or off, or auto (default)
```

With delivery blocked, tmux still tracks stops without a desktop waiter.
An `aborted` stop or one in view counts as seen; others are pending. Here
and on macOS, [in view](../../src/tmux.rs) means a focused attached client
shows that tmux window, not necessarily that the pane is selected. [tmux.conf](../../../../tmux/tmux.conf)
sets `focus-events on`; a terminal that doesn't report focus counts as
focused while attached. `--force` skips the visibility check only.

## Claude Code

[Claude's `hooks`](../../../../claude/settings.json) pass `--app claude`.
They check `command -v notifi >/dev/null || exit 0` so missing installations
stay quiet. All notifi hooks except `SessionEnd` are async. Restart Claude
after changing them: existing sessions keep their original hooks. See
[Claude settings](../../../../docs/features/agents.md) for the other hooks
and the Git filter on this file.

| Hook | Action |
| --- | --- |
| `UserPromptSubmit` | `start --hook` starts a fresh turn |
| `PermissionRequest` | `show --event attention` |
| `PostToolUse`, `PostToolUseFailure` | `start --hook` resumes only a stopped agent; no change if already running or forgotten |
| `Stop`, `StopFailure` | `show` for success, `show --event error` for failure |
| `SessionEnd` | Wait for `dismiss` before exit |

Observed on Claude Code v2.1.321:

- `PermissionRequest` fires as a permission dialog, `AskUserQuestion` or
  plan approval opens, not for commands auto mode approves itself. Answering
  produces `PostToolUse` only **after the tool runs**; the agent counts as
  waiting until then. Declining fires nothing, so the alert stays until the
  next prompt or end of turn.
- `/context` and `!command` don't fire `UserPromptSubmit`. Don't hook
  `SubagentStop`: it fires after every `Stop` too.
- Interrupting fires no `Stop`, no `PostToolUse` or `PostToolUseFailure`
  for a cut-short tool, and no `Notification` with `idle_prompt` (that comes
  60 seconds after a `Stop` and only then).

To catch interruptions, [start](../../src/show.rs) reads the hook JSON on
stdin and saves `transcript_path` and its current length. The prompt isn't
written yet; the previous turn could itself be an interrupt. On list, tree
or navigation, [`interrupted`](../../src/agents.rs) reads at most the last
64 KiB **after that offset** for each running Claude. It scans JSON lines
backwards for the last `user` or `assistant` row, ignoring later metadata.
A user turn starting with `[Request interrupted by user` means `aborted`
and seen, even during a tool. This format is undocumented; if it changes,
an interrupted agent can look running until its next prompt, stop or exit.

## Pi

`/notifi status` reports both the session preference and desktop policy.
`/notifi test` forces a finished notification. `/notifi on` and `/notifi off`
save the preference in the session. Off dismisses immediately. When disabled
or headless, Pi calls `dismiss` instead of `start` as work begins and doesn't
notify on stops.

[Activity tracking](../../../../pi/picosystem/activity.ts) feeds the
[Pi adapter](../../../../pi/picosystem/notifi/index.ts):

- Agent work, compaction and active or queued workers keep the pane running
  (`start`). A blocking UI prompt during a turn or compaction calls `show`
  with `attention`; closing it resumes work. Idle pickers don't notify.
- `agent_end` records the latest attempt, not the final result. Wait for
  `agent_settled`, compaction and worker result delivery so retries and
  queued follow-ups don't produce extra stops. `show` reports `finished`,
  `error` or `aborted`.
- A thread completing a routine assignment or a coordinator waiting for
  children calls `dismiss`, not `show`: no pending or seen record. Look in
  the [all-agents tree](tmux.md#which-panes-appear) for these idle panes.
  Human questions still show `attention` in the pane asking them. Errors,
  interruptions, unclassified stops and overall completion remain visible.
- The adapter serializes writes and drains them on shutdown: a slow `show`
  mustn't overtake `start` or `dismiss`. Quit and session replacement dismiss.
  `/reload` keeps settled pending and seen records for the same process and
  pane, but clears cancelled work and dialogs.

The process-local `threads:activity` event is separate from `delegate:activity`.
Emit `{ quiet: true }` during the run, **before** `agent_settled` (for example
in `agent_before_settle`), to dismiss only a successful stop. `{ quiet: false }`
revokes it; add `fault: true` to report an unsuccessful assignment even
when Pi stopped normally. Each `agent_start` resets the override, even on
retry or worker delivery.
When idle without a model turn, emit `{ alert: "attention" }` or
`{ alert: "error" }` once per incident, such as a stalled launch or dead
child. This reports a stop without starting work or opening a dialog.
Alerts during a run, compaction or local worker delivery are ignored.

Keep `execFile` direct for `start` and `show` with `--app pi`, and for
[`register-pi` at TUI startup and reload](tmux.md#which-panes-appear).
The parent must be Pi: [process identity](../../src/run.rs) uses PID **and
start time** (Linux `/proc`, macOS `proc_pidinfo`) to detect exit and PID
reuse. Claude's short-lived hook shell isn't the agent, so Claude records
don't use this check.

## Stale agents and missing icons

[The JSON records](../../src/state.rs), not the icons, are authoritative.
They're under `$XDG_RUNTIME_DIR/notifi/` or `/tmp/notifi-<uid>/notifi/` if
unset, as on macOS. Each file is keyed by escaped socket and pane ID from
`$TMUX` and `$TMUX_PANE`. It records the server PID, pane, harness, time
and either `running` details or an event with optional visit and notification
data. Updates under the record lock publish `running`, `pending` or `seen`
to the pane's `@notifi` option; cleanup unsets it.

Closing a pane, session or server normally runs the last dismiss (observed
with Claude Code v2.1.321 and Pi 1.5.2). No daemon or polling: [list and
navigation commands](../../src/agents.rs) reconcile records with live panes.
A dead pane or a new server reusing a socket and pane ID isn't a target.
Its stale record is pruned once no live Linux notification remains. If Pi
dies without `dismiss` and its shell stays open, the next reconciliation
removes its record and mark. A tool taking the foreground while Pi lives
doesn't.

## Verify

Run the [integration and adapter suites](../../README.md#tests). In [test_notifi.py](../../test_notifi.py),
focus on `-k tool_hook`, `-k interrupted`, `-k ssh_started_server` or
`-k pi_reload`. The [adapter tests](../../../../pi/picosystem/notifi/test/notifi.test.ts)
cover prompt ordering, retries, worker drain, shutdown and preferences.
