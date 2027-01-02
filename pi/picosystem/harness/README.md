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
- `/harness reset` starts fresh next time, keeping model, effort and speed. It doesn't
  delete either transcript or undo changes.
- First-use and permission dialogs cover the transcript and default to
  **Cancel**. Use PgDn/PgUp to read every page, then ↑/↓ and Enter on the
  last page to choose. Resizing or losing focus restarts the review.
  Esc denies a request; press Esc again after the dialog to interrupt
  the turn. **Allow once** can authorize work outside the default sandbox.
  Verify the full command, directory or patch. Unsupported requests are denied.
- To go back, select a regular Pi model, for example
  `/model openai-codex/gpt-6.3-astra`. Check your thinking level after switching.
  Native model selection, effort, usage, and limits are independent of Pi's
  defaults. Native agents don't use Pi thinking levels. Catalog context/output limits
  are placeholders. Where available, native token counts appear as
  separate usage in `/session`, not Pi context size. Totals are partial;
  zero Pi cost does **not** mean the CLI is free.

## Codex controls

1. Choose `/model harness/codex` in idle interactive Pi.
2. Type `/fast on`, review the cost warning and select **Use tier**.
   You don't have to set a model or lower your reasoning effort.
3. Submit your prompt. **Run agent** is a separate first-use decision.

These are Pi controls for the [Codex CLI](https://developers.openai.com/codex/speed/),
not commands forwarded as text. They don't change Codex config, Pi
thinking, the regular `openai-codex` provider or any other agent.

| Control | Effect |
|---|---|
| **Shift+Tab** | Cycle native effort in the idle editor without sending the draft. Uses Pi's `app.thinking.cycle` binding, including remaps. Watch the footer for the new value. |
| `/fast` | Choose a speed locally. Esc cancels. |
| `/fast on`, `/fast off`, `/fast default` | Request **Fast**, explicitly request **Standard** even if native Fast is on, or **inherit** the native thread/CLI setting (which may itself be premium). `/harness fast on\|off\|default` does the same. |
| `/harness effort <value>` | Request an effort supported by the native model. Values come from Codex, not Pi's thinking levels. |
| `/harness effort default` | Restore native effort. If you've already used an explicit effort **on the CLI default model**, this starts fresh so Codex won't restore that effort. A selected model can resume. |
| `/harness settings` | Review a catalog lookup, then use ↑/↓ and Enter to edit model, effort and speed. **Apply** saves the staged changes; Esc anywhere discards them. Other advertised tiers, such as Ultrafast or Flex, are separate choices, never upgrades from Fast. |
| `/harness` or `/harness status` | Show the next request and, when known, the current history's last observed native settings and token counts. No CLI launch. |

**Footer.** Look in Pi's usual model slot. For example,
`󱐋 GPT-6.3 Astra (CDX) · persistent` means Fast with the `persistent`
reasoning effort. Standard has no prefix; Ultrafast has two bolts and Flex
says `Flex`. An explicit choice wins over the reported thread setting.
With no override or readback, the model says `Default`, unknown effort is
omitted and there's no speed mark. Pi uses its local display name for a
known model ID, otherwise the ID itself. The footer never launches the CLI.

Changing settings updates the footer without printing a receipt.
`/harness status` shows the details, including plan, tool and diff counts
during a turn. Normal turns use Pi's spinner. Consent, permission reviews
and warnings about lost history still appear. In particular, setting a
model with `/harness model` starts fresh even for the same ID. Pi's model
picker and switch notices use the registered model ID.

**Cost and scope.** Faster tiers can consume more quota or cost more.
The speed mark shows the request or inherited setting, **not** a guarantee
or billing report. Codex reports its base thread tier separately. Speed
and effort changes normally preserve the exact thread; they are saved as
branch-local Pi metadata and retained by `/harness reset`. Changing the
selected model starts fresh and clears both overrides. With **Default (inherit)**
the choices follow whichever model Codex loads. A rewind, divergent branch
or invalid settings can drop overrides instead of reviving an old paid choice.

**Discovery and checks.** Shift+Tab uses efforts already known from a
catalog lookup or a capability check on the current thread. It cycles in
Codex's order, starting at the first choice if the footer shows no effort.
It skips `default` so cycling never resets history. Use `/harness effort default`
to restore inheritance.

If the list isn't known, Shift+Tab asks to **Read models** before changing
effort. `/harness settings` offers the same lookup each time. It starts
Codex with your local environment and may contact your account, but opens
no thread and sends no prompt. Esc cancels. Completion uses local choices
and the last such catalog in memory; startup, model selection and direct
commands don't fetch it. A catalog default isn't necessarily your configured
model. Until the model is known, choices span models and may not work together.

On a separately consented turn with overrides, Pi checks support against
the loaded model and provider, including enabled Fast features, **before**
sending the prompt. If Codex rejects a setting or can't confirm support,
no silent downgrade or automatic retry occurs. Check your CLI version
(0.180.0 or newer for the picker and speed), sign-in and settings outside Pi, then clear
or change the unsupported choice and submit again. If a known thread
loads a different model with an override, Pi stops rather than applying
the choice to that model. Even a failed preflight after admission spends
the old resume checkpoint.

The [usual context meter](../../docs/features/terminal.md#footer-and-usage)
uses the last reported model call and context window, not the whole turn
or guaranteed space remaining. Account limits come from Codex, without
extra requests or access to Pi's credentials. When the same thread and
model resume, the last measurements stay visible until updated or the
quota window expires. Only usable fresh-thread cumulative counts go to
Pi's separate usage accounting; resume would double count.

In a one-time patch review, each diff line is quoted as a JSON string
with a newline **between** strings. A final `""` preserves a trailing
newline. `| ` starts a display line, `: ` continues a wrapped line.
Ambiguous, changed, moved or oversized patches (over 32,768 characters
including escaped review details) are denied.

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
Native tools aren't Pi calls. Codex reports activity only on request;
other agents use short footer labels.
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

Keep [package order](../../config/settings.json): split-editor installs the
editor before harness wraps its thinking action. Threads verifies standalone
status, then harness matches interactive input to the text in the editor at
submission. Pi 1.12 also labels startup prompts interactive,
so the input label alone isn't enough. Load only trusted extensions and
SDK hosts. Missing Threads hooks fail closed.

## Verify

Run `npm test` here for standalone fixtures. [pi-check](../../docs/features/setup.md#verify)
also exercises the installed Pi SDK with a simulated TUI and an isolated
fake CLI on PATH, including first-use consent, catalog-only discovery,
staging and cancellation, Shift+Tab and remaps in Pi's `CustomEditor`,
Fast and effort on fresh and resumed turns,
rejected unsupported choices, the live model line, context, quota and
footer cleanup. No native agent or login is needed. Protocol targets:
Codex CLI 0.180.0 and Claude Code 2.1.352; CLI help, schemas and fixtures,
not live provider calls. Responses must use bounded newline-delimited JSON.
Five minutes without a complete event, one hour total, invalid output or
disconnect ends the turn. Process-group cleanup cannot undo completed
actions or stop remote work.
