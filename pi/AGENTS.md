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
| `prompts` | `prompts/` | Direct `.md` children become `/` commands |
| `extensions/immortalize` | `picosystem/immortalize/` | Bare extension: `/immortalize [name]` promotes a `qpi` (`pi --no-session`) conversation to a saved session |
| `extensions/tmux-sessionizer` | `picosystem/tmux-sessionizer/` | Bare extension: `ctrl+f` → `~/.local/bin/tmux-sessionizer` |
| `extensions/split-editor.json` | `config/split-editor.json` | Settings for the split-editor package |

`settings.json` lists individual `../skills/` directories. `brainstorm`,
`dev-memory` and `save-idea` can be picked automatically. Invoke the others
explicitly: `/skill:handoff [scope]`, `/skill:skel [project name]`,
`/skill:repo-docs [scope or focus]`, `/skill:release-readiness [scope]`,
`/skill:open-source [scope or publication goal]` or `/skill:ship [task]`.
Use `skel` for a new project's agent docs and checks. Use `repo-docs` at
any stage for human-facing docs. It agrees on audience and direction before
first drafts or substantial revisions, makes routine fixes directly and
flags engineering work rather than changing code or tooling.
Use `release-readiness` before going public or shipping a new version (e.g.
`/skill:release-readiness since v1.3.0`). It checks publication and usability,
leaves routine fixes uncommitted and never publishes.
`open-source` runs `repo-docs` then `release-readiness` in one session,
carries the maintainer's decisions across both stages, reconciles the docs
with the results and reports once.
Ship reads the three standalone stages in order: `/skill:implement` (local
commits), `/skill:review` (independent review and local fixes), `/skill:pr`
(push, open or update the PR and monitor CI). Merging stays with the user.
Both Pi and Claude append arguments when there is no placeholder. Keep
`socratic-tutor` Claude-only; don't link or discover the entire skills tree.

## Packages in `picosystem/`

| Dir | Purpose |
| --- | --- |
| `pdf-reader/` | Submodule. Four PDF tools with reading/citation guidance, `/pdf-index` for search maintenance, `/pdf-tools` for optional OCR/images. See its README. |
| `split-editor/` | Submodule. Edit the prompt in a tmux split with nvim. |
| `browse/` | `ctrl+b` for Vim-style transcript navigation and copying. Fullscreen TUI private dependencies live in `viewport.ts`. |
| `footer/` | Project, model, reasoning, context, `⸸` for ephemeral sessions and extension statuses. `usage.ts` reads Codex limits from responses; the dashboard fallback uses stored OAuth, never waits on a turn and is disabled with `PI_OFFLINE=1`. |
| `delegate/` | Headless workers. `/subagents` lists tasks, `/subagents cancel <name>` stops one. Profiles in `agents/`, task dirs in `~/.pi/agent/subagents/`. |
| `notifi/` | Running, attention, completion and failure via `notifi` (tmux on both platforms, desktop on Hyprland). See `../scripts/notifi/README.md`. |
| [`jobs/`](picosystem/jobs/README.md) | `job` runs a background shell command and delivers its result. `/jobs` lists jobs, follows logs and cancels commands. |
| `woke/` | Inhibits idle sleep while work remains (Linux logind or macOS caffeinate); `/woke` reports status. |
| `dev-memory/` | Gives the `dev-memory` skill a private workspace and an effort-name index. Refreshes it at the first model request and syncs in the background when the agent settles. |

`activity.ts` gives notifi and woke the same lifecycle: final `agent_settled`,
blocking UI prompts, compaction, shutdown and independent `delegate:activity`
and `jobs:activity` counts. Both use `delivery.ts` before reporting zero.
During a run it records results outside the steering queue (Esc clears it)
and requests continuation at the next turn boundary. During preparation
or manual compaction, `delegate:delivery` and `jobs:delivery` keep activity
open until Pi starts the run or returns to idle. Keep jobs first in
`packages` so it closes before slower shutdown handlers can delay it.
The parent chooses a capability profile, an exact provider/model and a
supported thinking level for every new task. `readonly` offers local search
and Git inspection (status, diff, log, show), `workspace` adds editing and
shell execution to local search, and `web` exposes only Exa search and fetch.
Only `web` reloads `builtin:mcp` under `--no-extensions`, without project MCP
overrides. The `subagent` description lists discovered profiles and gives
Luna/Sol/Astra selection guidance (`picosystem/delegate/index.ts`).
`subagent_continue` keeps the session and capabilities; optional `model`
and `thinking` changes persist independently. Tool results and `/subagents`
show the selection and transitions. See [the design](picosystem/idea/headless-subagents.md).
`subagents.concurrency` is 4; `subagents.inactivityTimeout` defaults to 600 seconds.
[Exa](https://docs.exa.ai/reference/exa-mcp) is rate-limited. If unavailable,
the parent can retrieve public primary sources directly over HTTP.

- Prefer packages over bare extensions. Create `picosystem/<name>/index.ts`
  and a `package.json` with `"pi": { "extensions": ["./index.ts"] }` and
  Pi peer dependencies. Add to `settings.json` and the `pi-check` inventory.
- `pdf-reader`, `split-editor` and `../skills` are independent repos. Commit
  and push there first, then commit the pointer here.
- Nvim integration is the separate `~/personal/wingman` plugin, loaded by
  `../nvim/lua/plugins/wingman.lua`.

## Exa sign-in

Once on each Linux or macOS machine, run `pi mcp login exa` and approve
in the browser. Check with `pi mcp list`. Restart existing Pi sessions
or use `/reload` after switching from the anonymous endpoint. Pi and its
web workers share the local `~/.pi/agent/mcp-auth.json`; never sync it.

## Verify

Tested with Pi 1.11.0. Use the Node.js Pi distribution (Node 22.19+), npm,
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
clipboard. The RPC check holds a shell job open across settlement and
checks `/woke`, result delivery and notification count. No automatic installs.
Failures exit nonzero; optional omissions are warnings. To check native UI
integration manually, use a fresh tmux pane and try `ctrl+b`, `/notifi test`,
`/jobs`, `/woke` and `/immortalize` in `qpi`.

`pi-check --live` additionally spends one small Codex prompt and runs a public
search and fetch with the web profile's tools, real Exa and a mock model.
This is a connectivity check, not a behavioral evaluation.

## Private development memory

When `~/dev-mem` exists, `dev-memory` mirrors the canonical Git worktree root
relative to home (or the launch directory for non-Git projects). It is disabled
in home itself, outside home, and in the vault. It neither creates workspaces
nor reads note contents: it advertises up to 32 direct slug-named directories
with a regular `README.md`. The skill handles detailed reading and updates.

The first `context_with_system` hook of each run waits for
`~/.local/bin/dev-sync --refresh` after Pi shows the submitted message.
The index is request-only, reused across tool calls and retries, not saved in
the transcript. `dev-sync` runs without waiting at final settlement. The CLI
owns locking, timeouts and the 60-second freshness window. Offline and conflict
warnings appear in the footer; conflicts also tell the model not to rely on
the notes.
`PI_OFFLINE=1` leaves the local index available without running `dev-sync`.
The package tests use temporary homes and a fake `dev-sync`.
