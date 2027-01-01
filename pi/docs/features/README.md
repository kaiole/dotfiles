# Pi features

[Editing and reload rules](../../AGENTS.md) · [Prerequisites and checks](setup.md#verify)

- [Defaults, commands and tools](setup.md) — model and thinking, `/go`,
  skills, Exa sign-in, Roblox Studio and loading extensions.
- [Native agents](../../picosystem/harness/README.md) — run Codex, Claude Code
  or Google Antigravity from the Pi editor with separate CLI histories.
  [Codex Fast mode, effort and settings](../../picosystem/harness/README.md#codex-controls).
- [Terminal and sessions](terminal.md) — edit a draft in nvim, [browse, search
  and copy the transcript](terminal.md#browse-the-transcript), switch projects,
  read usage or save a `qpi` chat.
- [Private memory and idea completion](memory.md) — what the model sees,
  when Pi syncs and how `@` picks notes alongside files.
- [Side conversations](../../picosystem/threads/README.md#side-conversations) —
  ask a read-only question, check progress, reopen and
  [save a reviewed note](../../picosystem/threads/README.md#send-a-reviewed-note-back).
- [Interactive threads](../../picosystem/threads/README.md) — coordinate work,
  track nested activity, [choose model and thinking](../../picosystem/threads/README.md#model-and-thinking),
  delegate to background tmux windows or
  [managed worktrees](../../picosystem/threads/README.md#managed-git-worktrees), review inherited
  constraints, pause new starts, pick a thread, answer blockers, recover
  assignments and refresh context.
- [Background jobs](../../picosystem/jobs/README.md) — run a long shell command
  in standalone Pi, follow its log and cancel it with `/jobs`.
- [Headless subagents](../../picosystem/delegate/README.md) — choose access
  and model, run tasks in parallel, continue or cancel them, diagnose failures
  and [control worker retention](../../picosystem/delegate/README.md#worker-retention).
  See [workers in threads](../../picosystem/threads/README.md#headless-workers)
  for shared checkout rules, background delivery and the per-tree cap.
- [Reading and citing PDFs](../../picosystem/pdf-reader/README.md) — four
  default tools, `/pdf-index` for search, `/pdf-tools` for OCR and images,
  [cache retention](../../picosystem/pdf-reader/README.md#cache-retention).
- [Agent notifications](../../../scripts/notifi/docs/features/lifecycle.md#pi) — `/notifi`,
  tmux status and desktop delivery. See Pi's [adapter](../../picosystem/notifi/index.ts)
  and [tests](../../picosystem/notifi/test/notifi.test.ts).
- [Stay awake while working](../../picosystem/woke/README.md) — `/woke`,
  Linux logind and macOS idle inhibitors.

Notifications and sleep share [activity.ts](../../picosystem/activity.ts).
It tracks blocking UI prompts, compaction, shutdown and active **and queued**
workers via `delegate:activity`, plus shell jobs and their pending results. `agent_end` records an attempt, not completion:
wait for final `agent_settled` and worker delivery before reporting idle.
[Run the offline checks](../../AGENTS.md#verify) to exercise both together.
