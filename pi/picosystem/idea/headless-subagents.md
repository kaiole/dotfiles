# Headless subagents (`delegate`)

Original design, updated with the shipped runtime and verification details.
Replaces the retired tmux implementation. Workers run headless and return their answer as the
tool result, the way Claude Code's Agent tool does. Nobody watches or steers
them.

## Goals

- No cap on the number of subagents. A queue limits how many run at once.
- Depth 1: a worker can never spawn workers.
- Synchronous by default. `background: true` when the parent has other work.
- Small: about 300 lines of source, plus tests.

## Not in v1

tmux windows, open/pin/keep/release, worker footer, steering a running worker,
`ask_question` and its mailbox, heartbeat and stall detection, groups,
worktrees and integration, per-profile cost and time limits, surviving the
parent, cleanup of old task directories.

Worktrees come back only after two parallel workers clobber a file. Then do it
Claude Code's way: an opt-in `isolation: "worktree"` that removes the worktree
if nothing changed and otherwise returns its path and branch. No merging in the
extension.

## Tools

```ts
subagent({ agent, task, model, thinking, name?, cwd?, background? })
subagent_continue({ name, message, model?, thinking?, background? })
subagent_wait({})
subagent_cancel({ name })
```

- `subagent`: start a worker from profile `agent`.
  - Synchronous: the tool call waits for the worker and returns its final
    answer.
  - Background: returns the task name at once. The result is steered in
    (`pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })`): pi
    adds it after the parent's current tool calls, or starts a turn when the
    parent is idle. Not a follow-up: that waits for the parent's whole run to
    end, so a busy parent never sees the result, asks the worker again, and
    then gets every result as its own turn.
- `subagent_continue`: resume a finished worker's session with a new message.
  Keep the saved capabilities and conversation. Optional model and thinking
  overrides persist independently; omit both to keep the latest selection.
  Start a fresh worker for an independent opinion.
- `subagent_wait`: when independent work runs out, wait for the next
  background completion (including failure or cancellation) instead of
  sleeping or polling. Return immediately if a result is waiting for delivery
  or no background work remains. The tool reports status only; the normal
  message carries the answer and usage is still recorded once. Steering
  interrupts the wait. Esc stops waiting without cancelling the workers.
- `subagent_cancel`: kill a background or queued worker. Esc in the parent
  already cancels synchronous ones.
- Fan-out: several `subagent` calls in one turn run in parallel (pi's default
  tool execution), and their results come back together. A codemode script can
  also start many with `Promise.all`. **Never mark these tools
  `executionMode: "sequential"`:** that makes the whole turn sequential.
- Names default to `<agent>-<n>`, unique within the parent session.

Human command: `/subagents` lists running, queued and recent tasks with their
profile, model, effort, transitions and session paths. `/subagents cancel <name>`
cancels one. Open a finished worker with `pi --session-dir <dir> --session <id>`.

## Profiles

Choose access independently of the task brief and model:

- `readonly`: local read/search plus `git_status`, `git_diff`, `git_log` and
  `git_show` via a worker-only extension. Check status and read untracked
  files separately; a diff against the base doesn't include them. Git helpers
  and clean filters are disabled, so filtered paths can differ from a normal
  working-tree diff. Inspect dirty submodules in their own checkout.
- `workspace`: local read/search, edit, write and shell (including tests).
- `web`: only global Exa search and fetch.

The parent supplies the responsibility and chooses an exact provider/model
and supported thinking level. The tool description gives advice based on
complexity, verifiability and consequences, not a fixed mapping from access.
Distinguish gathering evidence from judging it: Luna can find every use of an
API, Sol can trace how its callers interact, and Astra is preferred for
decisions about the API's design.
The tool allowlist limits operations; it is not a filesystem sandbox.

Discovery at session start (also on reload): bundled `agents/`, then
`~/.pi/agent/agents/`, then the nearest trusted project `.pi/agents/`.
A later file with the same name wins. The parent sees the effective names
and descriptions. Dispatch rechecks the current profiles.

Frontmatter: `name`, `description`, `tools`, and optionally `extensions`,
`skills` (preloaded into the prompt). The body is appended to the system
prompt. Remove legacy `model` and `thinking` fields from custom profiles.

**Any other key is an error for that profile.** An old `isolation: worktree`
must not be silently ignored and leave an editing worker in the shared
checkout. A broken override removes the profile rather than falling back to the
bundled one, as now.

Port from `sub-agents`: `parseAgent`/`discoverAgents`/`resolveLoadout` from
`src/agents.ts` (trimmed), `src/skills.ts` as is, and `piInvocation` from
`src/tmux.ts`.

## Launching a worker

```
pi --mode json --no-extensions -e <ext providing each tool>... \
   --no-prompt-templates --tools <profile tools> \
   --thinking <t> --model <provider/model> \
   --session-dir <task>/session --session-id <uuid> \
   --append-system-prompt <task>/prompt.md \
   --approve | --no-approve \
   -- <task text>
```

- `--no-extensions` also turns off built-in MCP. `-e` loads only the extensions
  needed by the profile. Only `web` explicitly loads `builtin:mcp`,
  with the two global Exa tools. No notifi, woke, footer or delegate in workers.
- `--tools` is an allowlist, so codemode is off unless the profile lists it.
- Skills and context files (`AGENTS.md`) are still discovered, as in a normal
  session.
- `--approve` only when the worker's cwd is the parent's and the parent's
  project is trusted. MCP workers always use `--no-approve` so project servers
  cannot replace global ones.
- Spawn with `detached: true`, so the worker leads its own process group, and
  `stdio: ["ignore", "pipe", "pipe"]`. Env: the parent's, plus
  `PI_SUBAGENT=1`.
- `--session-id` is chosen up front, so continuing a worker needs no parsing
  of its output.

Worker prompt (`prompt.md`): profile body, preloaded skills, then:

> You are a subagent. No human reads this session. Your final message is
> returned to the parent agent as your result. If you are blocked, state
> exactly what you need and stop. You share the checkout with the parent and
> possibly other workers: edit only files your task concerns, and do not
> commit, stash, checkout, reset or rebase.

## Depth guard

1. `resolveLoadout` refuses any profile tool whose name starts with
   `subagent`.
2. Workers never load this extension (`--no-extensions`).
3. With `PI_SUBAGENT=1` set, the extension registers nothing, in case a
   profile's `extensions` loads it anyway.

A worker with `bash` can still run `pi -p` itself. Accepted.

## Queue

- `subagents.concurrency` defaults to 32 per parent session. Extra calls queue
  in submission order rather than being rejected.
- A queued synchronous call shows "queued (n ahead)" through `onUpdate`.
- Status line: `agents 3 running · 5 queued` while any run.

## Reading the worker's output

Read stdout as JSONL events (`docs/json.md`).

- **Progress:** on each `tool_execution_start`, send `onUpdate` with the
  tool name and a short summary of its arguments, the elapsed time and the
  tokens.
- **Result:** profile, model and effort (including changes), status, usage,
  then the text of the last assistant `message_end`.
- **Success:** exit code 0, **and** that message's `stopReason` is not
  `error`, `aborted` or `length`, **and** `agent_settled.aborted` is
  false. In JSON mode a failed response does *not* give a non-zero exit code
  (`docs/cli-integration.md`), so the events decide.
- **Failure:** an error result naming the cause (exit code, stop reason or
  inactivity) with the last 40 lines of stderr. Never empty text that looks
  like success.
- **Inactivity:** no event for `subagents.inactivityTimeout` (default 10 min)
  kills the worker as failed. Long jobs are fine; silence isn't. pi already
  retries 429/529 itself (`auto_retry_*`).
- **Size:** cap the returned text at 2000 lines or 50 KB, like pi's bash
  output. Always save the full text to `<task>/result.md` and give its path
  when cut.
- Include the worker's token use and cost in the result details. Foreground
  results carry `usage`; background work uses `pi.appendUsage` as it arrives.
  Publish the result before clearing `delegate:activity` so lifecycle listeners
  don't report idle before the next turn starts.

## Cancelling and parent exit

- Kill = SIGTERM to the process group (`process.kill(-pid)`), then SIGKILL
  after 5 s. That takes the worker's `bash` children too.
- Synchronous worker: on the tool's `AbortSignal` (Esc).
- Background or queued worker: `subagent_cancel`. A queued one is just
  removed.
- Parent exit: kill every worker on `session_shutdown` and on process
  `exit`. Background work dies with the parent. If the parent is killed
  outright, workers can be orphaned; `tmux-orphans` covers that.
- A background result that finishes after its parent session changed is
  dropped. The session file still has it.

## Task directory

`~/.pi/agent/subagents/<parent-session-id>/<name>/`:

- `meta.json`: resolved loadout, previous selections, session id, status. Lets
  `subagent_continue` work after a parent `/reload` or resume.
- `prompt.md`, `session/`, `result.md`, `stderr.log`.

Kept out of the project's `/resume` list by `--session-dir`. No automatic
deletion in v1.

## Auth

No work needed. pi takes a cross-process lock for every `auth.json` write, and
refreshes OAuth inside `credentials.modify()`, re-checking the token's expiry
on the fresh copy. Parallel workers do one refresh between them.

## Tests

Use the mock provider from `delegate/test/fixtures/mock-provider.ts`.

- Success, an error stop reason with exit code 0, a non-zero exit, and
  inactivity each give the right result.
- Queue: N+3 calls run at most N at once and start in order.
- Abort kills the whole process group (a worker running `sleep` in `bash`
  is gone).
- A busy parent sees a background result between its tool calls. Cancel
  removes a queued task. Waits let Pi deliver interleaved steers and worker
  messages one at a time, even for two completions of the same worker.
  Foreground work doesn't wake a wait. Aborting a wait leaves the worker
  to wake the idle parent once; a session switch stops outstanding workers.
- `subagent_continue` preserves the session and capabilities across model
  and thinking changes, also after a reload.
- Truncation saves the full result and returns its path.
- Depth guard: a `subagent*` tool in a profile is refused, and nothing
  registers when `PI_SUBAGENT=1` is set.
- A profile with an unknown key (`isolation`) is rejected.

Run `pi-check` for the offline checks, including profile tool discovery, a
local MCP fixture, and real Pi sessions that check usage and delivery.
