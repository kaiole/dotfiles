# Headless subagents

Prefer a headless subagent for work one agent can complete independently,
including substantial implementation and testing. Workers can't delegate.
Each task runs in a separate Pi process with its own conversation. Workers
share the checkout, not the parent's transcript. Give each worker a
self-contained task and assign non-overlapping files to concurrent editors.
Include the rationale, relevant limits and what evidence to return, not raw
logs. Only [within a thread assignment](../threads/README.md#headless-workers)
are shared limits supplied automatically.

Use `/subagents` to see status, model changes and the command to open each
worker's session. Use `/subagents cancel <name>` to stop one. **Reloading or
switching sessions cancels running and queued work.** Consider
[interactive threads](../threads/README.md) when the agent could benefit
from delegating work of its own, needs to collaborate with the parent or
user, or must keep working after the parent closes.

## Tasks and profiles

For each `subagent` task choose a capability profile, an exact `provider/model`
and a supported thinking level. The [tool description](index.ts) lists discovered
profiles. Workers and [interactive threads](../threads/README.md#model-and-thinking)
share [model validation and Luna/Sol/Astra guidance](src/selection.ts).
[Native agents](../harness/README.md) cannot be worker models.
The first slash separates the provider from the model ID. A
[worker check](src/worker-selection.ts) rejects a different provider, model
or thinking level before the worker runs, even if the CLI found a fuzzy match.

Bundled profiles:

- [readonly](agents/readonly.md): local search and Git status, diff, log and show.
- [workspace](agents/workspace.md): local search, edits and shell commands.
- [web](agents/web.md): [Exa search and fetch](../../docs/features/setup.md#exa-sign-in) only.

Names are unique within a parent session. Tool results and `/subagents` report
model and thinking selections and changes. `subagent_continue` reopens a
finished worker with its saved conversation, tools and original directory,
even after the parent resumes. If it never started or its matching transcript
is missing, inspect any partial work and start a new task. Inside [Threads](../threads/README.md#headless-workers)
it must belong to the same assignment and revision. You can't continue a
standalone worker inside an assignment or vice versa. Model and thinking
overrides persist independently. Start a fresh task for a review that should
not inherit the implementer's conclusions.

[Profiles](agents/) specify access, not model choice. [src/agents.ts](src/agents.ts)
loads bundled profiles, then `<agent-dir>/agents/`, then the nearest trusted
project's `.pi/agents/`. The last definition wins. A broken override disables
the profile rather than falling back to potentially broader permissions.
Frontmatter takes `name`, `description`, `tools` and optional `extensions`
and `skills`. The body and preloaded skills go into the worker prompt.

Workers start with `--no-extensions` and an explicit tool list. Only the
bundled `web` profile loads MCP, without project overrides. Profiles cannot
list `subagent*` tools, and the extension skips registration when
`PI_SUBAGENT=1`. This prevents recursive delegation through the tools, not
arbitrary shell execution: a worker with Bash can still launch Pi itself.

## Scheduling and delivery

[src/run.ts](src/run.ts) owns one FIFO queue per parent session.
`subagents.concurrency` limits running processes (default 32), not total
submissions. Keep Pi's parallel tool execution: marking a tool sequential
would serialize the whole turn, even with free worker slots.

[index.ts](index.ts) routes results by call type and ownership:

- **Foreground** calls return the answer and usage together as a tool result.
  Aborting the call cancels the task.
- **Background** calls return immediately. Usage is recorded as it arrives.
  In ordinary Pi, each completion adds a `subagent-result` message. While
  busy, Pi appends results together after the current tool batch, outside
  the steering queue. Esc (RPC `clear_queue` then `abort`) keeps those
  answers in the transcript without restarting the run. A worker that
  finishes later, once Pi is idle, still wakes the parent on success or
  failure. Cancellation records a notice but never asks for a reply.
- **During a thread assignment**, background results instead go through
  [thread mail](../threads/mail.ts). End the turn to wait without holding a
  thread slot. Even an idle coordinator can receive an answer while other
  workers continue. `/threads show .` distinguishes finished, received and
  processed work. Pause, stop and checkout rules apply to foreground and
  background calls, including queued continuations.

Prefer foreground calls, in parallel in one turn. Use `background: true`
only while the parent has independent work. When that runs out, end the
turn in a thread or use `subagent_wait` instead of sleeping or polling. It
reports status, never the answer. Outside an assignment, Esc interrupts the wait
without killing the worker. In a thread, stopping the run also stops its
workers.

The extensions share a [lifecycle interface](../workers.ts) through the
session-local `delegate:connect` event. Delegate owns the queue, child process,
usage and saved files. [Threads](../threads/workers.ts) grants one lease per
invocation and records admission, ownership, cancellation and delivery in
its ledger. Workers don't run the interactive scheduler. Keep these ordering
guarantees when changing delivery:

1. Enqueue the answer before waking waiters or reporting zero activity.
   Otherwise the parent can go back to sleep or notify completion too early.
2. [Track standalone receipts](src/delivery.ts) separately from user steers
   and running tasks. Only the matching `custom_message` entry confirms
   delivery. A continued worker can finish twice before either answer is
   appended, and a deferred append bypasses extension message hooks.
3. A natural next turn sees the whole appended batch. Otherwise request
   one continuation at `agent_before_settle` after a successful response,
   not at `turn_end` where a later handler can still see Esc. An answer
   arriving too late for the last boundary stays available on the next
   prompt. Never replay it or carry a continuation across settlement.

## Diagnosing a worker

Look in `<agent-dir>/subagents/<parent-session-id>/<name>/`. The directory
holds the saved configuration and status (`meta.json`), appended instructions
(`prompt.md`), Pi transcript (`session/`), full latest result (`result.md`)
and any stderr (`stderr.log`). Large answers are truncated for the parent,
not on disk. For a truncated assignment result the message links to a
separate copy so a continuation can't overwrite it. After a crash, inspect
any unverified worker before starting fresh; don't replay its edits.

A zero exit code alone does not mean success. Check the JSON events for a
nonempty final assistant reply, its stop reason and a non-aborted
`agent_settled`. `subagents.inactivityTimeout` (default 600 seconds) measures
silence, not total runtime. Cancellation signals the worker's process group
with SIGTERM and escalates to SIGKILL after five seconds if necessary.

In Threads, the [Node preload](src/guard.mjs) also wraps Pi's detached
Bash launch. A watchdog inside that group stops background processes when
the shell exits or the worker dies, even if Pi can't run its signal handler.
Don't launch persistent services this way. This targets Pi 1.12's local
shell backend, not arbitrary daemons that start another session. Recheck
the spawn signature and the combined TUI tests on Pi upgrades.

## Worker retention

The global [settings](../../config/settings.json) keep worker files for **90
idle days**. Set `subagents.retentionDays` to a positive whole number; zero
or omission disables cleanup. Project settings can't shorten retention.
To keep one group indefinitely, put a `.keep` file in
`<agent-dir>/subagents/<parent-session-id>/`.

On interactive session start, [Delegate](src/retention.ts) periodically checks
this profile in the background (daily cooldown). It retires a parent's workers
together, only after all are finished and idle. This includes orphaned workers
and those from unsaved chats: a missing parent is not proof of abandonment.
Opening the parent or a worker in Pi with Delegate refreshes the group.
Active, queued, unverified and unrecognized groups are skipped. Threads must
also confirm that no assignment, runtime or outstanding delivery needs them.
A worker registered as a thread keeps its transcript. After an owner crash,
a stale running status can expire only if Threads verified the worker's loss
and the assignment has since closed.

Cleanup never deletes normal Pi sessions or the Threads ledger. You can still
open the parent and read its recorded results, but can't continue an expired
worker or open its full-result files. See [retention tests](test/retention.test.ts).

## Verify

Run [`pi-check`](../../AGENTS.md#verify) offline. The [delegate tests](test/delegate.test.ts)
exercise the SDK and real Pi processes with a mock provider, including
queue order, Esc during delivery, interleaved steering and usage accounting. The [runner tests](test/runner.test.ts)
cover launch gating and teardown. The [combined TUI suite](../threads/README.md#verify)
checks delivery through an interactive owner and cleanup after its death.
