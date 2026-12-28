# AGENTS.md — pi config

Pi's runtime home is `~/.pi/agent/`. `../scripts/install` links the resources
below; auth, sessions and model catalogs stay local. Edits are live. Start a
fresh Pi to pick up new defaults; `/reload` refreshes extensions and resources.

## Wiring

| Under `~/.pi/agent/` | Repo source | Role |
| --- | --- | --- |
| `settings.json` | `config/settings.json` | Codex GPT-6.3 Astra, medium thinking (adjust manually), native compaction, default tools plus codemode, packages, skills, theme |
| `mcp.json` | `config/mcp.json` | Native MCP: Exa search and fetch (OAuth) directly and through codemode; Roblox Studio (macOS) via codemode, disabled by default. With Studio MCP on, use `/mcp` → `roblox` → Enable in this project |
| `keybindings.json` | `config/keybindings.json` | TUI key overrides |
| `AGENTS.md` | `config/global.md` | Pi global instructions, separate from `../claude/CLAUDE.md` |
| `themes` | `themes/` | Generated `palette.json`; edit `../theme/templates/pi/themes/palette.json` per `../theme/AGENTS.md`, not the output |
| `prompts` | `prompts/` | Direct `.md` children become `/` commands. `/go [task or context]` delegates execution through verification. Bare `/go` uses the agreed-upon task. |
| `extensions/immortalize` | `picosystem/immortalize/` | Bare extension: `/immortalize [name]` promotes a `qpi` (`pi --no-session`) conversation to a saved session |
| `extensions/tmux-sessionizer` | `picosystem/tmux-sessionizer/` | Bare extension: `ctrl+f` → `~/.local/bin/tmux-sessionizer` |
| `extensions/split-editor.json` | `config/split-editor.json` | Settings for the split-editor package |

`settings.json` lists individual `../skills/` directories. `brainstorm`,
`dev-memory` and `save-idea` can be picked automatically. The rest are
explicit commands:

- `/skill:ship [task]` takes the work through independent review and CI
  to a PR. Merging stays with the user.
- `/skill:review [scope or base ref]` gets an independent review and
  leaves verified fixes uncommitted.
- `/skill:handoff [scope]` extracts context for another chat.
- `/skill:cpp-base [project or scope]` adapts a buildable C++23 reference
  project and its checks. With `skel`, initialize the docs first.
- `/skill:skel [project name]` sets up or refreshes a project's feature map,
  agent instructions and `./check`.
- `/skill:repo-docs [scope or focus]` writes and polishes human-facing docs,
  asking only about consequential editorial choices.
- `/skill:release-readiness [scope]` assesses going public and shipping a
  release separately, leaves routine fixes uncommitted and never publishes.

Both Pi and Claude append arguments when there is no placeholder. Keep
`socratic-tutor` Claude-only; don't link or discover the entire skills tree.

## Packages in `picosystem/`

| Dir | Purpose |
| --- | --- |
| `pdf-reader/` | Submodule. Four PDF tools with reading/citation guidance, `/pdf-index` for search maintenance, `/pdf-tools` for optional OCR/images. See its README. |
| `split-editor/` | Submodule. Edit the prompt in a tmux split with nvim. |
| `browse/` | `ctrl+b` browses the fullscreen transcript with Vim motions. `/` searches, `n/N` repeat, `v/V` select, `y` copies, `G` resumes following output and `q` returns to the draft. Private TUI dependencies live in `viewport.ts`. |
| `footer/` | Project, model, reasoning, context, `⸸` for ephemeral sessions and extension statuses. `usage.ts` reads Codex limits from responses; the dashboard fallback uses stored OAuth, never waits on a turn and is disabled with `PI_OFFLINE=1`. |
| `delegate/` | Headless workers. `/subagents` lists tasks, `/subagents cancel <name>` stops one. Profiles in `agents/`, task dirs in `~/.pi/agent/subagents/`. |
| `notifi/` | Running, attention, completion and failure via `notifi` (tmux on both platforms, native macOS banners, dunst on Hyprland). See `../scripts/notifi/README.md`. |
| `woke/` | Inhibits idle sleep while work remains (Linux logind or macOS caffeinate); `/woke` reports status. |
| `dev-memory/` | Gives the `dev-memory` skill a private `~/mem/dev` workspace and an effort-name index. Refreshes it at the first model request and syncs at settlement. Adds local `@` idea completion in the editor. |

`activity.ts` gives notifi and woke the same lifecycle: final `agent_settled`,
blocking UI prompts, compaction, shutdown and `delegate:activity` worker counts.
The parent chooses a capability profile, an exact provider/model and a
supported thinking level for every new task. `readonly` offers local search
and Git inspection (status, diff, log, show), `workspace` adds editing and
shell execution to local search, and `web` exposes only Exa search and fetch.
Only `web` reloads `builtin:mcp` under `--no-extensions`, without project MCP
overrides. The `subagent` description lists discovered profiles and gives
quality-first Luna/Sol/Astra guidance (`picosystem/delegate/index.ts`).
In an open session, `/reload` refreshes this guidance but cancels running
and queued workers. Check `/subagents` first.
`subagent_continue` keeps the session and capabilities; optional `model`
and `thinking` changes persist independently. Tool results and `/subagents`
show the selection and transitions. Prefer foreground calls (parallel in
one turn). Use `background: true` only when the parent has independent work,
then `subagent_wait` instead of sleeping or polling. Results still arrive
automatically. See the [delegate README](picosystem/delegate/README.md).
`subagents.concurrency` is 32 per parent session; extra calls queue in order.
`subagents.inactivityTimeout` defaults to 600 seconds.
[Exa](https://docs.exa.ai/reference/exa-mcp) is rate-limited. If unavailable,
the parent can retrieve public primary sources directly over HTTP.

- Prefer packages over bare extensions. Create `picosystem/<name>/index.ts`
  and a `package.json` with `"pi": { "extensions": ["./index.ts"] }` and
  Pi peer dependencies. Add to `settings.json` and the `pi-check` inventory.
- `pdf-reader`, `split-editor` and `../skills` are independent repos. Commit
  and push there first, then commit the pointer here.

## Exa sign-in

Once on each Linux or macOS machine, run `pi mcp login exa` and approve
in the browser. Check with `pi mcp list`. Restart existing Pi sessions
or use `/reload` after switching from the anonymous endpoint. Pi and its
web workers share the local `~/.pi/agent/mcp-auth.json`; never sync it.

## Verify

Tested with Pi 1.12.0. Use the Node.js Pi distribution (Node 22.19+), npm,
Git, tmux, nvim, fzf, ripgrep and the dotfiles commands. Install Poppler and qpdf
for PDFs (`brew install poppler qpdf` or Arch `pacman -S poppler qpdf`).
Tesseract plus language data is optional. Once per checkout, and after lockfile
updates, prepare the test dependencies separately:

```sh
cd ~/dotfiles/pi
for pkg in delegate immortalize pdf-reader; do
  (cd "picosystem/$pkg" && npm ci --ignore-scripts) || break
done
pi-check
```

`../scripts/pi-check/pi-check.mjs` runs offline: links, installed schemas,
local model catalog, binaries, discovery, host types and package tests. Real
Pi processes use a mock model, temporary session storage, a local MCP fixture
and a stub notification command. The fullscreen check uses a fake terminal and
clipboard. No automatic installs. Failures exit nonzero; optional omissions are
warnings. To check native UI integration manually, use a fresh tmux pane and
try `ctrl+b`, `/notifi test`, `/woke` and `/immortalize` in `qpi`.

`pi-check --live` additionally spends one small Codex prompt and runs a public
search and fetch with the web profile's tools, real Exa and a mock model.
This is a connectivity check, not a behavioral evaluation.

## Private development memory

When `~/mem` is a real directory, `dev-memory` mirrors the canonical Git
worktree root relative to home (or the canonical launch directory for non-Git
projects) under `~/mem/dev/<project>/`. It is disabled in home itself, outside
home, and in the vault or any alias to it. A symlinked `~/mem` disables both
indexing and sync hooks. The extension neither creates workspaces nor reads
note contents: it advertises up to 32 direct slug-named directories with a
regular `README.md` and no `.trash.md` marker (even a dangling link counts).
It does not follow symlinks under the vault when resolving `dev`, the mirror,
or the READMEs. It will not advertise a workspace if `dev` or any component
of the project mirror contains `README.md` or `.note.md`. The latter is a
CLI-owned reservation that protects a note even before its README is written.
Pi does not read the marker or require one for the effort index. The skill
handles detailed reading and updates.

Follow the [vault setup](../scripts/dev-sync/README.md#setup) and run
`dev-sync --enable` once per checkout, including upgrades, before unattended
Git synchronization.

The first `context_with_system` hook of each run waits for
`~/.local/bin/dev-sync --refresh` after Pi shows the submitted message.
The index is request-only, reused across tool calls and retries, not saved in
the transcript. `dev-sync` runs without waiting at final settlement. The CLI
owns locking, timeouts and the 60-second freshness window. Offline and conflict
warnings appear in the footer; conflicts also tell the model not to rely on
the notes.
`PI_OFFLINE=1` leaves the local index available without running `dev-sync`.

In the interactive editor, type `@` or `@<prefix>` to find active ideas by
slug or project-qualified prefix. In `~/cfc`, ideas come first; elsewhere
native file matches come first, then ideas from the current canonical project
before other ideas. Use `@./`, `@../`, `@~/`, `@/` or `@"` for explicit file
paths. Existing relative directories such as `@src/` also stay native; search
by slug if a project prefix collides with one. Bare `@` in `~/cfc` lists all
active ideas in a scrollable menu; other lookups show up to 20 matching ideas.
Select an idea to insert only its absolute `README.md` path in the draft.
Selection never submits the draft or reads the note.

On demand, the editor calls `~/.local/bin/idea list --json`. It expects an
array of active project-qualified directory strings (for example,
`["cfc/audio-engine", "dotfiles/skills/sync"]`) relative to `~/mem/ideas`,
with safe paths and regular `README.md` files checked by the CLI. Results and
failures are cached for two seconds; files still complete if lookup fails.
Idea data stays in the editor: the extension never adds it to model context.
The package's offline `npm test` uses temporary homes, a fake `dev-sync`
and a stub idea command.
