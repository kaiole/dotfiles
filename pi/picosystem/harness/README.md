# Native agents in Pi

Start a fresh interactive Pi in a trusted directory. Install and sign in to
the **official CLI** you want to use separately; check it works in that
directory on your normal PATH. There is no Pi login, adapter install or
credential import. Choose one of:

| Pi command | CLI | What the agent can do |
|---|---|---|
| `/model harness/codex` | [Codex](https://developers.openai.com/codex/app-server/) · `codex app-server --stdio` | Read-only command sandbox, command network disabled by default. Selected one-time command or file exceptions can be reviewed. Native MCP servers and hooks may operate outside the command sandbox. |
| `/model harness/claude` | [Claude Code](https://code.claude.com/docs/en/headless) · `claude -p` | Safe/restricted, strict MCP configuration, Read/Glob/Grep only, no interactive permission grants. This is not a filesystem sandbox. |
| `/model harness/antigravity` | [Google Antigravity](https://antigravity.google/docs/ide/extensions/acp/) · `agy acp --process-per-session` | Requires ACP v1 and advertised `default` approval mode. **Not read-only**: the agent may run commands or write without asking. Only simple, fully specified commands are eligible for one-time review. Experimental; tested with protocol fixtures only. |

Submit a **new plain-text prompt** in the Pi editor with Enter. Choose the
CLI's default model or set one first with `/harness model <id>` (for example,
`/harness model sonnet` for Claude).
Use a CLI-supported ID or alias, 1–200 ASCII letters, digits, dots,
underscores, colons or hyphens, starting with a letter or digit. Codex must
report the selected ID; Antigravity must advertise it. No catalog probe,
automatic model substitution or CLI launch on model selection.

- `/harness` shows the current agent, model override and whether the next
  prompt starts fresh or resumes. `/harness model default` clears the override.
  Setting a model starts a new native history. Within a Pi session, changing
  branches keeps the override from the selected branch, not a sibling.
- `/harness reset` starts fresh next time, keeping the override. It doesn't
  delete either transcript or undo changes.
- First-use and permission dialogs default to **Cancel**. Use PgDn/PgUp
  to read every page, then ↑/↓ and Enter on the last page to choose.
  Esc denies a request; press Esc again after the dialog to interrupt
  the turn. **Allow once** can authorize work outside the default sandbox.
  Verify the full command, directory or patch. Unsupported requests are denied.
- To go back, select a regular Pi model, for example
  `/model openai-codex/gpt-6.3-astra`. Check your thinking level after switching.
  Native model selection, effort, usage, and limits are independent of Pi's
  defaults. Pi thinking controls are off. Catalog context/output limits
  are placeholders. Where available, native token counts appear as
  separate usage in `/session`, not Pi context size. Totals are partial;
  zero Pi cost does **not** mean the CLI is free.

## What crosses the boundary

Pi provides the editor, visible conversation, progress, copy, notifications
and cancellation. This is a complete native agent turn, not a model API.
On first use per CLI and directory in a session runtime, Pi asks to run the
agent with your local account and settings. **Pi's tool restrictions, hooks
and approvals don't govern the native agent.** It can use its own environment,
configuration, project instructions, tools and files. Review those separately;
the current directory isn't a security boundary. Keep your PATH trusted.

Pi sends only the new literal text, not its earlier messages, system prompt,
skills, tools or MCP bridge. A native CLI may interpret that text itself.
Native tool activity appears as short status labels, not executable Pi calls.
The visible prompt and answer **are in Pi's transcript** and can be sent to
later Pi models, summarized, exported or shared. Use a separate Pi session
when histories should not mix. Pi also saves native session IDs as custom
entries. Even temporary Pi sessions may leave native CLI history on disk.

Each agent resumes only its own exact checkpoint on the same linear Pi
branch, session file and canonical directory. The old checkpoint is spent
before launch; a new one requires a completed reply and successful settlement.
Forks, clones, rewinds past the checkpoint, divergent branches, cancellations
and ambiguous failures start fresh with a notice. No latest-session lookup,
silent retry or automatic replay. If a turn fails, check the CLI and any
side effects before asking again. Use one Pi writer per session; don't edit
session files or separately continue a native session managed by Pi.

## Where it works

Use idle interactive Pi with project trust and the built-in read, bash,
edit and write tools enabled. No startup prompts (including `@file`), RPC,
print, JSON, workers, `--offline`, steering, follow-ups, images, skills or
prompt templates. Ordinary Pi commands and `!` shell shortcuts still run
in Pi. Finish a shell command before starting a native turn and vice versa.
If a failed shell launch left no completion record, reopen Pi to clear the hold.
Use a regular model for compaction,
branch summaries, [side chats](../threads/README.md#side-conversations),
[Threads](../threads/README.md) and [workers](../delegate/README.md).
A session already registered with Threads cannot run native agents, even
between assignments. Wait for workers and [jobs](../jobs/README.md) and
their deliveries. Pi restores your regular model if you try switching into
a native agent during a run or with coordination work outstanding. Neither
workers nor jobs can start during a native turn.

Keep [package order](../../config/settings.json): Threads verifies
standalone status, then harness matches interactive input to the text in
the editor at submission. Pi 1.12 also labels startup prompts interactive,
so the input label alone isn't enough. Load only trusted extensions and
SDK hosts. Missing Threads hooks fail closed.

## Verify

Run `npm test` here for standalone fixtures. [pi-check](../../docs/features/setup.md#verify)
also exercises the installed Pi SDK with a simulated TUI and an isolated
fake CLI on PATH. No native agent or login is needed. Protocol targets:
Codex CLI 0.180.0 and Claude Code 2.1.352; CLI help, schemas and fixtures,
not live provider calls. Responses must use bounded newline-delimited JSON.
Five minutes without a complete event, one hour total, invalid output or
disconnect ends the turn. Process-group cleanup cannot undo completed
actions or stop remote work.
