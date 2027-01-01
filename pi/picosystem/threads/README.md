# Interactive Pi threads

Ask Pi to delegate work to an interactive thread:

> Use a fresh thread with Astra at xhigh thinking to find the root cause of
> an intermittent failure in ../client. Review the findings before starting
> a fix. Run offline tests only. Don't push.

A coordinator prepares a brief and can keep working. Each child is a
full interactive Pi in the background. Its windows live in the reserved
`_pi_threads` session on the same tmux server, not in your project's window
list or [session picker](../../../tmux/README.md). The session starts detached
with the first worker and disappears with the last. You can visit a child,
close the coordinator and come back later. Reports reach a busy coordinator
between tool batches or wake it when idle.

Your main conversation coordinates the work. No separate manager or mode
is required. The [tool guidance](tools.ts) asks Pi to give known, actionable
answers before lengthy setup and to handle small tasks directly. For larger
tasks it keeps the plan, architecture, integration decisions and final
quality with the coordinator. Pi can delegate broad reading, heavy
implementation, lengthy integration, verification and log analysis. When
an assignment delegates to a thread or worker, [its prompt](member.ts)
reminds the coordinator to check decisive evidence and resolve disagreements
rather than replaying the work.
This is guidance, not enforcement. Use [a side](#side-conversations) to
explore ideas without steering the work.

Both threads and [headless subagents](../delegate/README.md) can implement
and test substantial changes. Prefer a thread when the agent could benefit
from delegating work or discussing decisions with you or the coordinator.
For example, a thread can implement a change, ask a [background subagent](#headless-workers)
for an independent review and address the findings before reporting back.
If one agent can do the work independently, prefer a headless subagent.

## Model and thinking

For a fresh `thread_create`, choose **both** an exact `model` (for example
`openai-codex/gpt-6.3-astra`) and a supported `thinking` level (for example
`high`). Threads and subagents share [selection guidance and validation](../delegate/src/selection.ts).
The first slash separates provider from model; model IDs may contain slashes.
[Native agents](../harness/README.md) are standalone only: not for assignments,
workers or side chats. Select a regular Pi model before registering with
Threads. Registered sessions cannot switch into a native agent.
The coordinator checks the pair before queueing work or preparing a worktree.
`thread_start` keeps the planned choice. Retrying a decision key with a
different selection is an error.

With `reuse`, omit either or both fields to keep that session's current or
restored values. The child checks the combination before its first request,
even in an already open window. If it can't apply the choice, it interrupts
rather than silently changing models or clamping the level. Inspect the
reason with `/threads show ID` and use a new decision for a different pair.
[First delivery](brief-selection.ts) checks automatic compaction too. A
rejected switch doesn't authorize inheriting a startup fallback on retry.

`thread_status` and `/threads` show the requested overrides, not live settings.
Pi saves changes in the child's transcript, not as global defaults. After the
first brief, `/model` and `/thinking` work normally. Reopening an existing
assignment doesn't reapply its original choices. If Pi couldn't restore the
latest selection, automatic mail stops before running on a fallback, even
if you opened an idle session manually before reuse. A prompt in an assigned
session also waits for a valid choice: Pi can otherwise save its fallback
before Threads can reject the turn. Exact
`--model` and `--thinking` overrides apply independently. Check both settings
before resuming. If a saved model disappeared, Threads won't assume that
the last physical response is a safe substitute for a missing router.

## Enable and start

Threads is enabled in [settings](../../config/settings.json) with capacity 3.
Start a fresh Node Pi in tmux. Finish running work before upgrading all
participants together; opening the ledger upgrades it to v6 in place.
Use the same agent directory in all windows. Load Threads **before** Notifi
so a failed settlement can override a normal stop, and **before** any extension
that transforms `input`: Pi keeps the source tag after a rewrite and doesn't
expose the original text to subsequent handlers. Treat earlier handlers as
trusted. Loading only with `pi -e` isn't enough: children use
normal package discovery and project trust. Use
[`/immortalize`](../../docs/features/terminal.md#save-a-temporary-chat) in
`qpi` first. Launch from the host, not a container or a tmux session routed
through a custom `default-command` (including ROS).

[Background jobs](../jobs/README.md) are for standalone sessions. In a
standalone chat, `thread_status` reviews earlier inputs without registering
a Threads writer, even while a job runs. That review alone doesn't make a
fork a thread either. Finish or cancel jobs and receive their results before
using other thread tools or `/threads`. Those actions and receiving a
[side note](#send-a-reviewed-note-back) can register a writer. Once
registered, use `bash` or start jobs in a separate session, even between
assignments or after reload.

Optional top-level settings: `"threads": { "capacity": 3, "global": 6, "workers": 32 }`.
The default is three executing interactive children per tree with no agent-wide
cap. Set `global` to limit those children across trees. Reservations count,
open windows don't. Waiting releases capacity; automatic continuations
reacquire it. Human replies can proceed even at capacity. Work in the same
Git checkout runs serially by default. The coordinator can mark independent
work `parallel`; this does **not** isolate files.

A queued brief is **ready to run**. The coordinator fills free slots while
working, even during a long tool or foreground worker. Pending human input,
drafts, dialogs, compaction, pauses and checkout conflicts can defer launches.
A busy coordinator counts as an editor of its checkout. End the turn to
release it and wait. For decisions that still depend on another task, use
`planned: true` and prepare a fresh brief with `thread_start` later. Don't
rely on time to change or withdraw a queued brief.

## Managed Git worktrees

> Give the parser change its own worktree from this checkout's committed
> HEAD. Run the offline tests there and report the commit ID for review.
> Leave integration to me.

Normally `thread_create` works directly in the supplied `cwd`. For a **trusted
local Git repository**, set `isolation: "worktree"` and point `cwd` at the
checkout root (including a linked checkout). This prepares a new detached
worktree **during the tool call**, before waiting for thread capacity.
The child uses the normal slot limit but has its own checkout. Don't combine it with
`parallel`, `reuse` or `planned`. For tentative work, issue a ready request
later or use a manually prepared directory with ordinary planning.

- [Preparation](worktree.ts) pins the commit, **not your working files**.
  Staged edits, unstaged changes, untracked or ignored files (including local
  dependencies and secrets) and initialized submodules stay behind. Anything
  committed is included, even secrets. No setup command,
  environment copy or separate project provisioning. Put reusable build and
  test instructions in tracked project AGENTS.md or supply them in the brief.
  Use a prepared `cwd` when you need those files, another ref, filters, sparse
  checkouts, LFS, custom Git settings or a specific environment.
- The checkout lives under private `<agent-dir>/thread-worktrees/<uuid>`.
  The Git operation ignores system/global config and Git environment overrides,
  disables hooks, network protocols and submodule recursion, and rejects
  unsupported repository settings (including filters and includes). This is
  **not a sandbox**. Objects, refs and repository config are shared. Don't
  change repository configuration, move paths or run maintenance during
  preparation. The child is an ordinary interactive Pi with normal tmux
  environment, project discovery and trust checks. Remove Git overrides
  such as `GIT_DIR` from tmux before launching. Its own later commands
  don't inherit preparation's Git safeguards.
- Use the same decision key on retry. `thread_status` and `/threads show ID`
  show the source, destination, original base and preparation result. A
  matching retry returns the original decision, even after HEAD moves.
  `preparing` is not a runnable plan. A stop, owner loss or error can leave
  a held or incomplete record and partial Git state. Inspect the location,
  processes and `git worktree list` before cancelling. Don't replay the effect
  or trust a partial checkout. Delegate again with a **new key** if needed.
  Even cancellation before first admission can leave files and registration.
- **Leave HEAD detached.** Review the reported commits and any remaining
  changes. Preserve wanted commits with a named ref or integrate them before
  removing the worktree; detached commits can later be garbage-collected.
  Nothing merges, pushes or cleans up automatically. After all work has
  stopped and you no longer need to reopen the session, manually run
  `git worktree remove <destination>` from the source for a verified clean
  checkout. Don't force removal. Missing or replaced checkouts and changed
  registrations prevent reopening; a new session should use a fresh key.

## Side conversations

Run **`/side`** in a saved interactive Pi in tmux. Send your first prompt
in the original so Pi saves its transcript. You needn't wait for the answer.
A separate window opens in the same tmux session. No model request runs
until you ask something. Or use **`/side Why did we choose this provider?`**
to ask immediately. Everything after the command is question text, even
`/quit`, `!`, quotes and `@file`. No shell, file expansion or command
dispatch. This doesn't steer the original, pin a child, create an assignment,
consume a worker slot or copy pending work. Opening more sides is fine.
Use your normal tmux keys to switch windows. Close either with `/quit`.

- **`/sides`** lists this agent directory's sides from any saved ordinary
  Pi. **`/sides ID`** accepts a unique ID prefix and focuses the verified
  window or reopens the same history, even after the original closes.
  The initial question is consumed once, never replayed on reopen. After a
  failed launch, close the error window and retry; an unclaimed launch
  expires after 30 seconds. Ask again if the question didn't get through.
- **`/parent`** shows recent saved progress without calling a model. The
  side model can also check `parent_status` when asked. This is a bounded
  view of the last saved branch, **not** a live stream, proof of settlement
  or a way to send instructions. A branch switch without an append may
  not yet be on disk. Progress follows only the first continuation written
  from the captured point after opening the side, not an older descendant
  or a later sibling. Missing, moved, incomplete, divergent or oversized
  (over 128 MiB) transcripts aren't followed. The side itself can continue.
- Use `/compact` independently. The [side launcher](side-run.ts) runs the
  same Pi SDK and a minimal TUI, with in-memory settings, the parent's
  provider/model and thinking, and only read, search, list and status tools.
  Models requiring an extension are unavailable; there's no silent fallback.
  No project or global extensions, MCP, skills, prompt templates, delegation,
  shell escapes, writing tools, native session changes or reload. Use
  `/sides`, **not** `pi --session`, to reopen.

### Send a reviewed note back

In an idle side, run **`/save`** or **`/save Focus on the cache decision and why`**.
This makes one [summary request](side-save.ts) to the side model, without
tools, using the new user and assistant text since the last confirmed save.
It reads across side compactions but excludes the parent snapshot, images,
tool calls and results, and thinking. Very long discussions can exceed the
model's input limit; a failed or incomplete summary doesn't advance the
cursor. Save periodically. Review for errors and sensitive information.

Edit the draft in Pi, then check the exact note, destination and branch.
Use Page Up/Down to review a long note, then ↑/↓ to choose **Queue this
note** and Enter to confirm. Cancel is selected initially. Escape at either
step cancels.
Nothing goes back without confirmation. The side stays open. The next
save starts after that discussion **even if the note is still pending**.
Notes are labeled context, not user prompts, tasks, scope changes or grants.
No merge, model wake, delivery turn or thread report.

- **`/parent`** in the side shows outstanding notes and delivery status.
  **`/sides`** in ordinary Pi shows counts and holds. Check again after
  delivery: **delivered** means a receipt in the original transcript, not
  that the model has read it or that it survives later compaction or forks.
- [Delivery](side-delivery.ts) uses the original interactive Pi, after
  tools or when idle. A staged report, handoff, pause, queued input or
  dialog can defer it. Drafts stay untouched. A confirmed note can register
  a single Threads writer but creates no assignment or pin. The original
  window can close, including by automatic thread cleanup.
- Offline? Reopen the original file in its original directory with the
  same agent directory and extension. No daemon writes session files.
  Return to the original continuation in `/tree` if needed. A changed
  file, different assignment, revision change or conflicting branch can
  hold delivery indefinitely. A matching completed assignment is fine,
  as is a standalone parent beginning its first coordinator assignment.
  Don't bypass a hold: inspect the queued text in the side instead.
  Delivery retries automatically if the original target becomes safe;
  allow 30 seconds after resolving a hold.
- The private `sides/index.db` stores confirmed notes with the cursor and
  receipt. Keep it with the transcripts. Reopening after a crash checks
  for the note ID before appending; it doesn't copy a delivered note to
  another branch. Like any other delivered context, it can appear in
  subsequent summaries or history inherited by a fork.

### Side context and storage

[Snapshot](side-context.ts): quoted background from the active, edited,
compaction-aware branch at the instant you run the command. Includes summaries,
questions and visible assistant text through the last completed exchange,
plus a separate digest of newer work (including requested tool names) and
loaded project notes. No tools' arguments or results, thinking, custom worker
mail, approval records or assignment prompts. The system prompt treats
history as evidence, not instructions or permission. During a run a stop
is provisional until successful settlement; after reopening the parent,
Pi only retains the recorded stops. Long excerpts keep both ends and mark
omissions: roughly 20k characters of history, 5k of progress plus the latest
question, and 10k of notes, with individual message limits. This isn't a full
transcript or secret scrubber: summaries and visible text can contain
sensitive information.

Keep [side transcripts and metadata](sides.ts) private under
`<agent-dir>/sides/`, outside native resume discovery. The index binds a side
to the original file, session ID, cwd and branch prefix. A launch ticket
and process identity gate access before the SDK opens the side. This is
cooperative, **not a sandbox**: Pi can read local files as you, and other
programs or Pi with extensions disabled aren't bound by the checks.

## Headless workers

Use `subagent` to start a worker or `subagent_continue` to resume one. Choose
[readonly, web or workspace](../delegate/README.md#tasks-and-profiles)
and set `background: true` if there's independent work to do. For example:

> Have a readonly worker check the assumptions while you implement the fix.
> Review its answer and the test results before reporting back.

- Call foreground workers directly, not through codemode. Pi must retain the
  invocation ID with the answer. A background answer, failure or cancellation
  goes to **its owner's inbox**, not the owner's parent.
  It can arrive after tools, before settlement or on an idle turn. End the
  turn to wait and release interactive capacity. `subagent_wait` also works
  but keeps the turn open. Neither polling nor a separate tmux window is needed.
- Each call inherits the assignment's limits, never an approval or private
  override. A continuation needs the **same assignment and revision**, even
  after reload. Start fresh after an interruption, scope change or reuse.
  Finish standalone workers and receive their results before starting a tree.
- The coordinator's `threads.workers` limits executing headless calls across
  the tree (default 32, saved when the tree starts). Each owner also has its
  own [FIFO and concurrency limit](../delegate/README.md#scheduling-and-delivery).
  Neither cap consumes interactive slots. Pauses hold queued calls; already
  running workers can finish. The usual delivery holds apply.
- Assign non-overlapping files within an assignment. A worker with write,
  shell or unknown tools reserves its actual checkout even while its owner
  waits. Other assignments wait to dispatch there; a conflicting worker
  start fails instead of blocking two editors on each other. An assignment's
  `parallel` opt-in covers its own checkout, not arbitrary `cwd` overrides.
  Changing a [checkout boundary](checkout.ts) (for example, adding a
  nested `.git`) can stop a launch. Inspect the original reservation and
  finish or cancel that work before starting under the new root.
- Outstanding workers and unread results prevent completion and handoff.
  Interrupting, revoking or cancelling the assignment stops queued and running
  workers and retires outstanding answers. This does not roll back edits.
  A cancellation report can precede the last worker's exit. Wait for the
  follow-up confirming that the workers stopped.
- A busy checkout can reject an interactive prompt. Retry it after the
  other writer stops; a later mail delivery won't run the rejected prompt.

## Inspect and intervene

`/threads` shows assignments across this agent directory, including closed
sessions. Use the **assignment ID** in the first column, not the session ID,
name or window index. Use `.` for the active assignment in this Pi. Or run
**`/threads pick`** and select an assignment, then an action. Escape goes
back from the actions to the list. The same checks and confirmations apply.

The [footer](../../docs/features/terminal.md) counts unfinished direct children
by state, not by occupied slots. `2 nested` adds two unfinished threads below
those children. `↳ 3 workers` counts queued, starting and running headless
calls anywhere below you, including workers still stopping after cancellation.
Neither includes detached branches. Local workers have their own indicator.
`unread` counts automatic mail to **you** without a
receipt, not passive updates or reports already in the active conversation.
`/threads show ID` keeps received reports visible until settlement.
`/threads` and `/threads show ID` list each worker invocation, its revision,
cwd, execution state and delivery (unread, received, processed or discarded).
Use `/subagents` in the owner window for its files and session command, or
`/subagents cancel NAME` to stop just one worker. [Worker retention](../delegate/README.md#worker-retention)
waits for settlement, including delivery and offline assignments. The ledger
and interactive transcripts do not expire with the worker files.

| Command | Effect |
| --- | --- |
| `/threads show ID` | Inspect the brief, directive, state, pending mail, child decisions and transcript path. |
| `/threads open ID` | Visit a live window, including one waiting on project trust, or reopen the exact saved transcript. |
| `/threads pause ID [tree]` | Hold new thread and headless starts and automatic delivery. Let current work finish; keep reports. |
| `/threads interrupt ID [tree]` | Request a stop. An already running tool may still have effects. Escape is local. |
| `/threads resume ID [tree]` | Lift pauses on this assignment or request recovery after inspection. Use `tree` to lift a user tree pause and resume descendants too. Open offline participants separately. |
| `/threads cancel ID [tree]` | Abandon work, not the transcript. Resolve children first or cancel the tree. |
| `/threads detach ID` | Stop a started child's automatic reporting. Resume independently; inherited limits remain. |
| `/threads scope [ID] [tree]` | Enter a directive if none exists, or correct the local assignment. `tree` replaces the directive at that link for descendants too. |
| `/threads revoke ID [tree]` | Invalidate an approval and stop affected work for review. |
| `/threads release ID` | Remove the pin against automatic close. This doesn't kill a pane. |

Use [prefix y](../../../scripts/notifi/docs/features/tmux.md) to jump to a
human blocker, or `/threads open ID` to visit any assignment. Switch back
with **prefix o**. Only explicit navigation changes focus. Don't rename
the reserved session or use it for other work.
Direct intervention pins a child and tells its parent **that**
you intervened, not what you typed. No handback is needed. Pi can still
report decisions and results; don't put secrets in briefs or reports.
Untouched, automatically launched children can close after successful
settlement or cancellation (including takeover). Pi waits for in-flight
work to stop. Viewing the window defers closure until you leave. Drafts,
dialogs, pins, reuse and uncertain ownership prevent closure. Interrupted
and failed assignments stay available for inspection. Manually reopened
sessions don't auto-close.
Routine child success and waiting are quiet. Failures, interruptions, user
questions and the overall finish remain visible. Each Pi owns its own
[sleep inhibitor](../woke/README.md).

## Scope and tools

The first `thread_create` or `thread_handoff` records the initiating
interactive prompt. Only a matching [local `/go`](../../prompts/go.md) expansion
is copied; other transformations and ambiguous quoting retain the raw
invocation. When there are earlier inputs, **the coordinator reviews them
first**, without a user form.
[`thread_status` pages through the active branch](conversation.ts), including
pre-compaction history, since the previous assignment boundary. The model
selects applicable task-wide directions and constraints by entry ID. Pi
checks that review reached a later model turn and copies the selected
inputs verbatim, not agent-authored quotations. The assignment and its
scope commit together. Unselected history isn't forwarded.

Pi stores a small `thread-input` provenance marker in the native transcript
for delivered interactive prompts outside assignments. Ordinary conversations
need no ledger or extra model calls. A user role alone isn't proof: older
unmarked inputs, extension messages and delivered steers can inform **limits
only**, not grants. Pending input delays admission. Withdrawn prompts don't
count. For mixed, private or oversized material (16,000 characters of
earlier excerpts total), the coordinator can add narrower limits instead
of forwarding the whole turn. The model judges relevance; review doesn't
prove it understood every restriction.

Inspect with `/threads show .`. Use `/threads scope` for corrections or new
authority during an assignment. A correction interrupts affected runs and
returns unstarted work to planning. A local override isn't forwarded.
Current assignment ancestry, not conversation origin, supplies limits on
each request, including after refresh or restart.

- [`thread_create`](tools.ts) queues a focused brief in a cwd. Explain the
  task and why it matters, key decisions, references, risks, deliverable
  and what evidence to return, including disagreements. Don't repeat the
  shared directive and limits; use `constraints` for additional limits.
  Children don't get your full conversation or local overrides. Reuse
  a stable decision key on retry. A tentative plan needs `thread_start` with
  a current brief. Reuse an idle, saved session in this tree for continuity
  or start fresh for an independent review.
- `thread_status` inspects decisions and inbox. Don't poll. Use `thread_send`
  between direct parent and child; use passive `progress: true` for routine
  news, ordinary updates for decisions and material changes. Messages to
  an unstarted child wait for its brief. Answer a
  `thread_block` parent question with its `replyTo` ID. Ask the human directly
  for permission, in the window where the action will run.
- Tell the coordinator **“Finish current assignments but don't start more
  until I return.”** `thread_pause` holds new starts across its subtree or a
  direct child's, including reserved windows still at project trust. Already
  admitted work can finish. A coordinator pausing itself keeps ordinary
  reports pending but can still answer blockers. Questions take priority
  at safe idle boundaries; they don't steer a busy conversation. Ask to
  resume and confirm in Pi: `thread_resume` lifts only that coordinator's own
  hold. It cannot undo a `/threads pause`, another hold or an interruption.
  The command pause is stronger: it also stops automatic delivery.
- `thread_complete` stages a child report with changes, verification and
  issues. Finish with a normal reply and no more tool calls. Publication waits
  for successful settlement and resolved children, reports and workers.
  `thread_cancel` abandons a direct child's work. If it hasn't started, the
  tool confirms that once; the cancellation stays in `thread_status` without
  sending a report back to the caller. Human cancellations still notify the
  coordinator. Check for in-flight changes after cancelling started work
  or an interrupted launch whose admission is uncertain.
- `thread_takeover` lets a coordinator retire an interrupted direct assignment
  it will finish itself. First read the interruption report, wait for the child
  to stop, check processes and partial edits, and resolve any descendants.
  Record the evidence and remaining work. The assignment is **cancelled** with
  the reason and evidence, not reported as successful. No approval transfers.
  Human stops (including Escape during retry backoff or recovery
  compaction), scope changes, divergent branches and pauses need human review.
  Escape during recovery also stops queued follow-ups from continuing the run.
- `thread_handoff` replaces model context at a safe boundary with a curated
  summary and next step. The session ID, prior history, constraints and
  unresolved inbox survive. A blocked refresh (for example, an unsent
  draft) interrupts rather than completing the assignment. Inspect and
  resume before retrying. This is separate from automatic compaction.

Only the human can widen scope. An exception applies to the exact next
tool and arguments in this assignment and revision. Changed calls, scope
changes, reuse and delegation don't carry the grant. Reports, role labels
and summaries aren't authorization. Headless prompts are static; don't
send work that needs a live decision or exception. These checks aren't a sandbox:
Pi and its extensions run as you, and prose cannot police equivalent shell
commands or undo a tool that's already running.

## Recovery

Pi's JSONL is the transcript. [The private ledger](store.ts) is
`<agent-dir>/threads.db` (normally `~/.pi/agent/threads.db`). Keep both local.
A session has one registered writer and at most one active assignment.
With the extension loaded in the Node Pi CLI, registered transcripts require
interactive Pi. Print and JSON exit before dispatching prompts or slash
commands; RPC requests shutdown. This is cooperative ownership, not a file
lock against other programs, SDK hosts or Pi with extensions disabled.
A window closing is **not** a completion signal.

- **Interactive children survive their coordinator; its headless workers
  don't.** Closing, reloading or replacing an owner stops its workers. The
  [ledger](store.ts) records a reservation and process identity before a
  [launch gate](../delegate/src/guard.mjs) lets the worker enter Pi. If the
  owner dies, its pipe closes and the worker signals its process group.
  A stuck process can delay cleanup. Check any orphan PID and partial edits;
  reservations stay until exit can be verified. Lost calls aren't replayed.
- Reopen a closed coordinator with `/threads open ID` from another saved Pi
  or `pi --session /exact/path.jsonl` in its cwd. Running children survive.
  Prepared work needs its responsible coordinator online and unpaused
  through delivery of the first brief, even in a window already at project
  trust. A scope change before delivery retires that brief. Prepare a new
  one with `thread_start` or cancel. No daemon starts Pi.
- If a child goes offline while waiting, reopen it to consume replies.
  A stalled launch or unresolved interruption alerts the idle coordinator.
  When only technically interrupted work remains, Pi can ask once more at
  the end of the run to resolve it explicitly. A final reply alone doesn't
  resolve a child. The tree stays open until the work is accounted for.
- For `interrupted`, inspect the transcript, actual files and child decisions
  before resuming. Check a stalled startup for a trust prompt. If there is no
  verified transcript, inspect the pane and any edits; cancel and prepare
  fresh work rather than guessing. Don't recreate a missing file by ID.
  Since v3 the ledger tracks first admission separately from reserving a window
  or queueing a turn. If Pi didn't accept the brief, resume returns the
  assignment to planning. On upgrade, uncertain legacy starts require
  inspection and a new brief.
- `/tree` interrupts coordination **before** switching branches, even if a
  later summary is cancelled. Return to the coordinated branch and use
  `/threads resume .` there. If an idle session has no assignment, reload on
  the original branch to recheck reuse. A fork with thread history also
  requires interactive Pi, but inherits no assignment or permission.
  Give it a new directive. Reload reconnects threads but
  [cancels local headless workers](../../AGENTS.md).
- The first delivery stores a reference in Pi's transcript. Inspect the
  actual brief with `/threads show ID`. Threads supplies the text from the
  ledger only after admission, including for later summaries and forks.
  Virtual model routers see the reference, not provisional instructions.
  A rejected delivery doesn't acknowledge other mail bundled with it.
  If the active history includes a rejected plaintext brief from an older
  version or a discarded worker answer, select a physical model. Pi would
  otherwise show the unfiltered text to a router before Threads can hide it.
  Switching to such a router mid-turn stops the run and disables that route
  in this Pi until reload. The on-disk model configuration doesn't change.
- Discarded worker results remain in the audit transcript, not the model's
  context, including on reuse, handoff and fork. Compaction defers if it
  would summarize an answer that can still be retired before settlement.
  After reload, Threads won't warm a frozen request whose assignment
  revision it can no longer verify. This can't retract decisions or prose
  already written using an answer.
- [Reports, updates and worker results](mail.ts) arrive in batches of up to
  four between tools. Pi checks again before settling, so a report arriving during a reply
  can trigger another turn before the finish notification. The model is told
  not to announce completion while children or unread messages remain.
  New mail invalidates a staged child report; review it before calling
  `thread_complete` again. Pauses, pending input and drafts can defer
  delivery. Progress alone never starts a turn.
- A busy SQLite writer delays ledger decisions, not the tool's external
  effects. Lifecycle hooks retry a contended preflight or rolled-back decision
  for up to 15 seconds, rechecking ownership and scope. Pi does not rerun a
  tool or launch a second pane to recover a write. A failed final write
  cannot publish success; inspect the reported failure before recovery.
- Delivery is at least once. Enqueue, active-branch receipt and
  a processed decision are distinct. SQLite can commit a report and its
  outbox together, not a tool's external effects. Recovery never blindly
  replays an interrupted edit.

## Verify

From this directory, `node --experimental-strip-types --test test/*.test.ts`
runs ledger, lifecycle and disposable tmux tests. [`pi-check`](../../docs/features/setup.md#verify)
also runs [the real TUI suite](test/tui.py) with a scripted provider, temporary
checkouts, a private tmux server and notification stubs. Run just that suite
with `python3 test/tui.py`. Use `-k thread_selection` to check model and effort
on fresh, reopened and live sessions, or `-k background` for the combined Delegate and
Threads cases, including local MCP, pause, interruption, reload, fork,
compaction and process loss. `-k job_exclusion` checks standalone status
reviews, forks and first registration, including a nested job during a ledger retry.
The navigation case uses the existing release
notifi binary in isolated SSH mode, or skips without it or `script`. No live
provider or desktop delivery is needed.
