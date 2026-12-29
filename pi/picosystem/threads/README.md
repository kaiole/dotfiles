# Interactive Pi threads

Ask Pi to use threads for work that deserves its own conversation:

> Use a fresh thread to investigate the failure in ../client. Review the
> findings before starting a fix. Run offline tests only. Don't push.

A coordinator prepares a brief, then **ends its turn**. Each child is an
interactive Pi in a new, unfocused window of the same tmux session. You can
answer it there, close the coordinator and come back later. Reports wake the
coordinator when it's safe to continue. For short tasks that can be cancelled
with the parent, use [headless subagents](../delegate/README.md) instead.

## Enable and start

Include `"~/dotfiles/pi/picosystem/threads"` in `packages` in
[settings](../../config/settings.json). Start a fresh Node Pi in tmux.
Use the same agent directory in all windows. Loading only with `pi -e` isn't
enough: children use normal package discovery and project trust. Use
[`/immortalize`](../../docs/features/terminal.md#save-a-temporary-chat) in
`qpi` first. Launch from the host, not a container or a tmux session routed
through a custom `default-command` (including ROS).

Optional top-level settings: `"threads": { "capacity": 3, "global": 6 }`.
The default is three executing children per tree with no agent-wide cap.
Reservations count, open windows don't. Waiting releases capacity; automatic
continuations reacquire it. A human reply can proceed even at capacity.
Work in the same Git checkout runs serially by default. The coordinator can
mark independent work `parallel`; this does **not** isolate files. Headless
worker limits are separate.

## Inspect and intervene

`/threads` shows assignments across this agent directory, including closed
sessions. Use the **assignment ID** in the first column, not the session ID,
name or window index. Use `.` for the active assignment in this Pi.

| Command | Effect |
| --- | --- |
| `/threads show ID` | Inspect the brief, directive, state, pending mail, child decisions and transcript path. |
| `/threads open ID` | Visit a live window, including one waiting on project trust, or reopen the exact saved transcript. |
| `/threads pause ID [tree]` | Hold new starts and delivery. Let current work finish; keep reports. |
| `/threads interrupt ID [tree]` | Request a stop. An already running tool may still have effects. Escape is local. |
| `/threads resume ID [tree]` | Lift a pause or request recovery after inspection. Use `tree` to lift a tree pause. Open offline participants separately. |
| `/threads cancel ID [tree]` | Abandon work, not the transcript. Resolve children first or cancel the tree. |
| `/threads detach ID` | Stop a started child's automatic reporting. Resume independently; inherited limits remain. |
| `/threads scope [ID] [tree]` | Enter a directive if none exists, or correct the local assignment. `tree` replaces the directive at that link for descendants too. |
| `/threads revoke ID [tree]` | Invalidate an approval and stop affected work for review. |
| `/threads release ID` | Remove the pin against automatic close. This doesn't kill a pane. |

Use [prefix y](../../../scripts/notifi/docs/features/tmux.md) to jump to a
human blocker. Direct intervention pins a child and tells its parent **that**
you intervened, not what you typed. No handback is needed. Pi can still
report decisions and results; don't put secrets in briefs or reports.
Untouched, automatically launched children can close after successful
settlement. Drafts, dialogs and uncertain input or ownership prevent closure.
Routine child success and waiting are quiet. Failures, interruptions, user
questions and the overall finish remain visible. Each Pi owns its own
[sleep inhibitor](../woke/README.md).

## Scope and tools

The first assignment records the initiating interactive prompt (including
the local `/go` expansion), **not** the full conversation. Inspect it with
`/threads show .`; set scope explicitly if important constraints are in earlier
messages. Queued input doesn't replace that initiating directive.
A correction interrupts affected runs and returns unstarted work
to planning. A local override isn't forwarded. Current assignment ancestry,
not conversation origin, supplies limits on each request.

- [`thread_create`](tools.ts) queues a self-contained brief in a cwd. Reuse
  a stable decision key on retry. A tentative plan needs `thread_start` with
  a current brief. Reuse an idle, saved session in this tree for continuity
  or start fresh for an independent review.
- `thread_status` inspects decisions and inbox. Don't poll. Use `thread_send`
  between direct parent and child; progress is passive. Answer a
  `thread_block` parent question with its `replyTo` ID. Ask the human directly
  for permission, in the window where the action will run.
- `thread_complete` stages a child report with changes, verification and
  issues. Finish with a normal reply and no more tool calls. Publication waits
  for successful settlement and resolved children, reports and workers.
  `thread_cancel` abandons a direct child's work.
- `thread_handoff` replaces model context at a safe boundary with a curated
  summary and next step. The session ID, prior history, constraints and
  unresolved inbox survive. This is separate from automatic compaction.

Only the human can widen scope. An exception applies to the exact next
tool and arguments in this assignment and revision. Changed calls, scope
changes, reuse and delegation don't carry the grant. Reports, role labels
and summaries aren't authorization. During an assignment, headless calls
must run in the foreground so interruption can reach them. Their prompts are
static; don't send work that needs a live exception. These checks aren't a sandbox:
Pi and its extensions run as you, and prose cannot police equivalent shell
commands or undo a tool that's already running.

## Recovery

Pi's JSONL is the transcript. [The private ledger](store.ts) is
`<agent-dir>/threads.db` (normally `~/.pi/agent/threads.db`). Keep both local.
A session has one registered writer and at most one active assignment.
A window closing is **not** a completion signal.

- Reopen a closed coordinator with `/threads open ID` from another saved Pi
  or `pi --session /exact/path.jsonl` in its cwd. Running children survive.
  Prepared work waits for its responsible coordinator. No daemon starts Pi.
- For `interrupted`, inspect the transcript, actual files and child decisions
  before resuming. Check a stalled startup for a trust prompt. If there is no
  verified transcript, inspect the pane and any edits; cancel and prepare
  fresh work rather than guessing. Don't recreate a missing file by ID.
- After `/tree`, return to the coordinated branch and use `/threads resume .`
  there. A fork doesn't inherit assignments or permission. Give it a new
  directive. Reload reconnects threads but [cancels local headless workers](../../AGENTS.md).
- [Delivery](mail.ts) is at least once. Enqueue, active-branch receipt and
  a processed decision are distinct. SQLite can commit a report and its
  outbox together, not a tool's external effects. Recovery never blindly
  replays an interrupted edit.

## Verify

From this directory, `node --experimental-strip-types --test test/*.test.ts`
runs ledger, lifecycle and disposable tmux tests. [`pi-check`](../../docs/features/setup.md#verify)
also runs [the real TUI suite](test/tui.py) with a scripted provider, temporary
checkouts, a private tmux server and notification stubs. Run just that suite
with `python3 test/tui.py`. The navigation case uses the existing release
notifi binary in isolated SSH mode, or skips without it or `script`. No live
provider or desktop delivery is needed.
