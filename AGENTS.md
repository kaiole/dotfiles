# AGENTS.md — dotfiles

Map of this repo. Find the component, read its deep doc **before editing it**
if one is listed, then follow the entry file. Use `rg` for details; this file
only says where things live and how they connect.

## Rules that apply everywhere

- **Edits are live.** `scripts/install` symlinks directories into place (table
  below), so editing here changes the running config. Configs refer to the
  same files as both `~/.config/<dir>` and `~/dotfiles/<dir>`.
- **Generated files.** Every path under the `# theme:` block in `.gitignore` is
  rendered from `theme/templates/<same path>`. Never edit an output; edit the
  template and run `theme`. Any color change goes through `theme/AGENTS.md`.
- **Submodules are separate repos:** `skills` and
  `pi/picosystem/{pdf-reader,split-editor}`. Commit inside
  them first, then commit the pointer bump here.
- **Platforms.** Linux (Hyprland) is primary. macOS-only: `aerospace/`, `mini/`,
  `zsh/.zshrc.local.macbook`, Ghostty's untracked `mac.ghostty`.
- **Global agent instructions** are per harness and kept separate on purpose.
  pi's are `pi/config/global.md` → `~/.pi/agent/AGENTS.md`; they aren't about
  this repo. Claude Code's are `claude/CLAUDE.md` → `~/.claude/CLAUDE.md`,
  evaluated in `evals/suites/global-instructions/`; compare changes against
  the incumbent there, and don't copy pi's.
- When you add, move or rewire a component, update its row here and its row
  in the `links` table of `scripts/install`; the next pull links it on the
  other machine.

## Commits

- Commit coherent changes, not each iteration. Include their tests and docs.
- Small incidental cleanup can ride along; keep unrelated behavior changes separate.
- Follow Conventional Commits (`type(scope): summary`, scope = component dir)
  and standard git message format: imperative subject under 50 characters,
  then optionally a blank line and a short body wrapped at 72 columns.
- Add a body only for what the subject and diff can't show: the cause, a
  non-obvious reason, a measurement, or a rejected alternative. Removals,
  renames and doc fixes usually need none. Use `- ` bullets for several
  distinct changes.

## Components

| Dir | Linked as | Entry point and wiring | Read first |
| --- | --- | --- | --- |
| `nvim/` | `~/.config/nvim` | `init.lua` (load order); plugins via `vim.pack` | `nvim/AGENTS.md` |
| `theme/` | `theme` command → `scripts/theme/theme` | `build.lua` renders `templates/`; `load.lua` gives Lua configs the palette; `theme set` live-reloads apps; `theme check` lists stale outputs | `theme/AGENTS.md` |
| `skills/` | pi: `brainstorm`, `cpp-base`, `dev-memory`, `handoff`, `release-readiness`, `repo-docs`, `review`, `save-idea`, `ship` and `skel` via `skills` in `pi/config/settings.json`; Claude Code: `brainstorm`, `cpp-base`, `handoff`, `save-idea`, `skel` and `socratic-tutor`, each linked as `~/.claude/skills/<name>` | Submodule of harness-neutral `SKILL.md` dirs; `skel` sets up a feature map, agent instructions and `./check`; `cpp-base` adapts a buildable C++23 template (use `skel` first when combining); `review` keeps fixes local; `ship` takes a task through independent review and CI to a PR without merging; add a Claude link only for a skill Claude should use | — |
| `pi/` | `~/.pi/agent/{settings,keybindings,mcp}.json`, `~/.pi/agent/AGENTS.md`, `~/.pi/agent/{extensions/*,prompts,themes}` | `config/settings.json` lists packages, skills, theme; `config/mcp.json` exposes Exa search and fetch | `pi/AGENTS.md` |
| `zsh/` | `~/.zshrc`, `~/.zshenv`, `~/.zshrc.local` → `.zshrc.local.linux`, `~/.dircolors` → `themes/.dircolors` | `.zshrc` (host), `ros.zsh` (ROS container), both source `shared/init.zsh` | `zsh/README.md` |
| `scripts/` | `~/.local/bin/<cmd>` via `scripts/install` | One dir per tool; `install` applies the repo to the machine: its `links` table makes every link in this column, then it builds the Rust commands and runs `theme`; `install --check` only reports; `hooks/apply`, linked into `.git/hooks`, reruns it after a pull, rebase or branch switch; untracked `install.skip` lists links a machine keeps as its own files | `scripts/README.md` |
| `scripts/dev-sync/` | `~/.local/bin/{dev-sync,idea,mem}`, `~/Library/LaunchAgents/local.dev-sync.plist` (macOS) | Private Git checkout `~/mem`: user-selected drafts under `ideas/`, agent handoffs under `dev/`. `mem` also runs as `idea`; `zsh/mem.zsh` adds shortcuts in the checkout. Pi, systemd and launchd run `dev-sync`; full sync purges 30-day trash | `scripts/dev-sync/README.md` |
| `scripts/pi-check/` | `~/.local/bin/pi-check` | `pi-check.mjs` checks installed Pi, its configuration and extensions offline; `--live` also spends a provider prompt and calls Exa | `pi/AGENTS.md` |
| `scripts/tmux-sessionizer/` | `~/.local/bin/tmux-sessionizer`, `~/.config/tmux-sessionizer` | `tmux-sessionizer` (bash), `presets/`, `ros-tmux` for container panes; `~/personal/rec` uses `dev` (shell, vim, agent; vim focused), `~/personal/vibes`, `~/dotfiles`, `~/prod` and `~/cfc` use `agent` (one agent window); `~/mem` opens as `mem`; `_mem` is reserved for `tmux/mem.sh`; bound to `C-f` in tmux (host Claude Code panes, via the root binding), nvim, pi, and tmux `prefix C-f` everywhere | `scripts/tmux-sessionizer/ROS.md` (ROS) |
| `scripts/notifi/` | `~/.local/bin/notifi` (Linux, macOS), `~/Applications/Notifi.app` (macOS) | Rust crate and macOS Swift helper, built by `scripts/install`. `src/main.rs` (commands), `show.rs` (stops, waiter, start), `agents.rs` (records, next, go, visit, exit cleanup), `pick.rs` (native tmux agent tree), `desktop.rs` (focus), `tmux.rs`/`hyprland.rs`/`dbus.rs` (protocols). Read Speed in the README before starting a process or waiting for one. Hooks in `claude/settings.json` and `pi/picosystem/notifi/` call `start`, `show` and `dismiss` on exit. One JSON record per pane in `$XDG_RUNTIME_DIR/notifi/`, no daemon. On Hyprland, `show` sends a dunst notification; Super+Y (`go`) invokes Focus or cycles pending then seen agents, Super+Shift+Y cycles running agents, Super+N closes the notification without forgetting the agent (`hypr/config/keybindings.lua`). On macOS, `macos/Notifi.swift` posts native banners; a click calls `focus-banner` (`src/macos.rs`) to match a tmux client by TTY, focus Ghostty via AppleScript and visit the pane. SSH-started servers default to tmux only. | `scripts/notifi/README.md` |
| `scripts/waybar_media/` | `~/.local/bin/waybar_media` (built by `scripts/install`) | Rust crate, one file; `waybar_media <player> <width>` follows one MPRIS player on the session bus (`dbus` crate, libdbus) and prints waybar JSON for `custom/spotify`: "artist - title" on each change, cut to `width - 3` cells if it must be, then always followed by "..."; a still title is only as wide as it is, a longer one scrolls at the full width while it plays; an empty line (module hidden) when the player closes; `width` must equal the module's `max-length`; `cargo test` covers the scroll and the text | — |
| `scripts/awake/` | `~/.local/bin/awake` (Linux, macOS) | Zsh; `awake` toggles a sleep-only lock for remote work, machine-wide and with no timeout: on Linux `systemd-inhibit --what=sleep --mode=block` run as the transient user unit `awake.service` (so it outlives the pane, tmux and SSH, and stopping it leaves no orphans), on macOS `caffeinate -i` named `awake:caffeinate` to distinguish it from other assertions; `awake status` and the 󰛐 in tmux (`status --tmux`) also count Mini Caffeine and manual `caffeinate` sleep assertions on macOS (`pmset -g assertions`, excluding Pi's `_woke` holder and `claude:caffeinate`); the toggle only controls its own lock; bound to `prefix a` in `tmux/tmux.conf`; hypridle's suspend waits on it like on `claude/keep-awake.sh`'s lock | — |
| `scripts/tmux-orphans/` | `~/.local/bin/tmux-orphans` (Linux) | Zsh; finds `tmux-spawn-*.scope` cgroups with no child of a tmux server, i.e. processes left by closed panes; skips `wl-copy` (Wayland clipboard owner); `-k` sends SIGTERM, then SIGKILL, to the listed PIDs | — |
| `scripts/wall_select/` | `~/.local/bin/wall_select` (built by `scripts/install`) | Rust crate; `src/main.rs` (startup, toggle), `ui.rs` (layer shell, input), `draw.rs` (layout matching the old rofi theme); bound to Super+W in `hypr/config/keybindings.lua`; colors from a theme template | — |
| `tmux/` | `~/.config/tmux` | `tmux.conf`; prefix is `C-Space`; sources generated `colors.conf`; `prefix r` reloads; `prefix b` toggles a floating, unfocused shell-shortcuts pane (`shortcuts.sh`), kept top-right by a `window-resized` hook; `prefix N` toggles the mem pane (`mem.sh`: a hidden `_mem` session in `~/vault` holds nvim on `mem.md` and a plain shell for an agent; one at a time floats in the current window, a real pane so pastes stay bracketed, and goes back to `_mem` when hidden; `prefix v` swaps it between nvim and the shell; a `window-resized` hook keeps it at 80%, centred; quitting nvim kills the session); `agents.conf` binds `prefix g` to this server's native agent tree (`notifi pick`), `prefix R/P/S` to running/pending/seen, and `prefix y` to the next waiting agent (`notifi next --tmux`); inside the tree `a/r/p/s` switch views without a prefix, `c` resets to all agents and a header above the tree (its pane's top border) brackets the active view; `@notifi` on each pane drives the tree icons in generated `colors.conf`; see `scripts/notifi/`; new-window/split binds go through `ros-tmux` only in ROS sessions (`@ros_container`); clipboard follows the attached terminal: `set-clipboard on` forwards copy mode and applications' OSC 52 (Pi via `PI_CLIPBOARD_OSC52` in `zsh/.zshenv`, Neovim via `nvim/lua/config/clipboard.lua`), and desktop variables (`WAYLAND_DISPLAY`, `DISPLAY`, …) are left out of `update-environment` so an SSH attach doesn't strip them, while `desktop-env.sh` imports them from systemd's user environment before the first pane and on `client-attached`, clearing old per-session removal markers | — |
| `hypr/` | `~/.config/hypr` | `hyprland.lua` (Lua, `hl.*` API) requires `config/*.lua`; bind targets in `scripts/`; `hypridle.conf`, `hyprlock.conf` | `hypr/AGENTS.md` |
| `waybar/` | `~/.config/waybar` | `config.jsonc`, `style.css` imports generated `color.css`; modules run `waybar_media` (`custom/spotify`, see `scripts/waybar_media/`) and `scripts/waybar_cava` (linked into `~/.local/bin`) | — |
| `rofi/` | `~/.config/rofi` | `config.rasi` → `themes/theme.rasi` → generated `share/colors.rasi` + `share/fonts.rasi`; opened by `hypr/scripts/toggle_rofi` | — |
| `dunst/` | `~/.config/dunst` | `dunstrc` + generated drop-in `dunstrc.d/99-palette.conf` | — |
| `ghostty/` | `~/.config/ghostty` | `config.ghostty`; includes untracked per-host `arch.ghostty`/`mac.ghostty`; `theme = palette` (generated) | — |
| `yazi/` | `~/.config/yazi` | `yazi.toml`, `keymap.toml`; `theme.toml` generated | — |
| `claude/` | `~/.claude/settings.json`, `~/.claude/statusline.sh`, `~/.claude/keep-awake.sh`, `~/.claude/CLAUDE.md`, `~/.claude/themes`, `~/.claude/agents`; `~/cfc/.claude/settings.json` → `cfc.settings.json`; `~/.claude/skills/{brainstorm,cpp-base,socratic-tutor,handoff,save-idea,skel}` → `skills/<name>` (see `skills/`; `~/.claude/skills` itself stays a real dir for Claude's synced skills) | Claude Code settings, status line and global instructions (`CLAUDE.md`); `agents/general-purpose.md` replaces the built-in subagent of that name (Opus, six tools, for tasks that edit files) and `agents/scout.md` is the read-only delegate (Sonnet), so subagents don't inherit the session's model; `cfc.settings.json` turns auto memory off in `~/cfc` (context-free chat, available through tmux-sessionizer), the empty directory where ideas are talked through, so one session there can't inform the next; `theme: custom:palette` selects the generated `themes/palette.json`, which Claude Code reloads when it changes; `hooks` in `settings.json` call `notifi` when Claude finishes, fails or asks for input, when it goes to work on your answer, and when it exits; they also run `keep-awake.sh`, which blocks idle suspend (logind inhibitor on Linux, `caffeinate -i` on macOS) from a prompt until Claude stops, per session; `.gitattributes` runs `settings.json` through the `claude-settings` filter in `git/config` (needs `jq`), which drops `model`/`modelSettings` and sorts keys, so `/model` and Claude's rewrites stay local | `evals/AGENTS.md` (before editing `CLAUDE.md`) |
| `evals/` | not linked | Personal agent experiments. Read the local rules before designing, changing or running an eval. Live runs need explicit approval. | `evals/AGENTS.md` |
| `ruff/` | `~/.config/ruff` | `ruff.toml`: user-level fallback (80 columns), ignored by projects with their own ruff config; used by nvim's `gw` | — |
| `btop/` | `~/.config/btop/themes` | Theme only (generated); `btop.conf` is untracked | — |
| `fastfetch/` | `~/.config/fastfetch` | `config.jsonc` is fully generated; edit the template | — |
| `helium/` | loaded unpacked in Helium (`chrome://extensions`) | `theme/manifest.json` is a generated theme extension; reload it there after `theme set` | — |
| `hyprcast/` | `~/.config/hyprcast` | `overlay.toml` generated | — |
| `satty/` | `~/.config/satty` | `config.toml`; `overrides.css` generated; opened by the Edit action on `hypr/scripts/screenshot` notifications | — |
| `git/` | `~/.config/git` | `config` (global; replaces `~/.gitconfig`, which git would read too): identity, signing, zdiff3 conflicts, rerere, histogram diffs, `git mergetool` → nvimdiff (`LOCAL,MERGED,REMOTE`); `ignore` is the global gitignore; defines the `claude-settings` clean filter | — |
| `systemd/` | `~/.config/systemd/user/<unit>`, one link per unit (Linux) | User units; `dev-sync.timer` runs `dev-sync` every five minutes and `media-clean.timer` runs `media-clean` (`scripts/media-clean/`) daily; `install` doesn't run systemctl: after linking a new unit, `systemctl --user daemon-reload && systemctl --user enable --now <timer>` | — |
| `scripts/media-clean/` | `~/.local/bin/media-clean` (Linux) | Bash; deletes files in `~/media/obs` (OBS recordings) older than seven days; run by `systemd/media-clean.timer`; `save` in `zsh/media-save.zsh` keeps a recording by moving it to `~/media/saved` | — |
| `pacman/` | `~/.config/pacman` (Linux) | `makepkg.conf`: user overrides sourced after `/etc/makepkg.conf` (`MAKEFLAGS` for AUR builds) | — |
| `pz/` | `~/.config/pz` | `config.toml`: sync folder and picker keys; plain config, not themed | — |
| `sioyek/`, `fontconfig/`, `user-dirs.dirs` | `~/.config/<name>` | Plain app configs, not themed | — |
| `aerospace/` | `~/.config/aerospace` (macOS) | `aerospace.toml`; `fl.md` = FL Studio tiling notes | — |
| `mini/` | `~/.config/mini/{config,theme}.toml` (macOS) | `config.toml` sets ⌘Space and launch at login; `theme.toml` hides the results scrollbar and is not generated by `theme` | — |

## Verify

- Links and generated files: `scripts/install --check` exits 0.
- Theme: `theme` exits 0 and `git status` shows no generated files.
- nvim, zsh, pi, dev-sync, tmux-sessionizer, notifi: the checks in their docs.
- Hyprland: the checks in `hypr/AGENTS.md`.
- Ghostty: `ghostty +validate-config`. tmux: `tmux source-file ~/dotfiles/tmux/tmux.conf`.
