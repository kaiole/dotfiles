# Scripts

Standalone commands, one directory per tool.

| Directory | Commands |
| --- | --- |
| `awake/` | `awake`: toggles a machine-wide lock against idle sleep (not screen blanking or locking) that outlives the pane, tmux and SSH, until toggled off or a reboot; `prefix a` in tmux toggles the same lock (Linux: `awake.service`; macOS: `caffeinate -i`). `awake status` and the 󰛐 before the tmux session also count Mini Caffeine and manual `caffeinate` sleep locks on macOS. |
| `clang/` | `cfmt`, `tidy` |
| [dev-sync/](dev-sync/README.md) | `idea` and `mem`: manage private ideas and development notes in `~/mem`. `dev-sync`: Git sync and trash expiry via Pi, a five-minute user timer (systemd or launchd) and manual handoffs |
| `media-clean/` | `media-clean`: deletes OBS recordings in `~/media/obs` older than seven days; run daily by `../systemd/media-clean.timer` (Linux only) |
| `notifi/` | `notifi`: native tmux tree for pi and Claude Code (`prefix g` for all, `R/P/S` for running/pending/seen), next waiting agent (`prefix y`) and clickable desktop notifications (macOS and Hyprland); see [notifi/README.md](notifi/README.md) (Rust and Swift) |
| `pi-check/` | `pi-check`: check Pi offline after upgrades; `--live` adds a real model prompt and Exa search/fetch. See [Pi setup and checks](../pi/AGENTS.md#verify). |
| `scratch/` | `scratch` (completion: `zsh/completions/_scratch`) |
| `theme/` | `theme` (see `../theme/AGENTS.md`) |
| `tmux-orphans/` | `tmux-orphans`: lists processes that outlived their tmux pane (each pane is a systemd scope); `-k` stops them; skips `wl-copy`, which must outlive the copy (Linux/systemd only) |
| `tmux-sessionizer/` | `tmux-sessionizer`, its config, presets and tests; ROS workflow in [`tmux-sessionizer/ROS.md`](tmux-sessionizer/ROS.md) |
| `wall_select/` | `wall_select`, the Super+W wallpaper picker (Rust; Linux/Hyprland only) |
| `waybar_media/` | `waybar_media`: what an MPRIS player is playing, for waybar's music module; scrolls a title wider than the module (Rust; Linux only) |

## Check awake

On macOS, `awake status` lists the active sources, e.g. `awake: on (awake,
Mini Caffeine)`. Only the first is controlled by `awake` or `prefix a`.
The toggle reports its own lock, so the 󰛐 stays on if you release it while
Mini or a separate `caffeinate` is still preventing sleep. Pi, Claude,
display-only locks and unrelated system assertions don't count. This is
an indicator of manual locks, not a guarantee the machine will sleep.

Run `zsh scripts/awake/test.zsh` from the repo root for status fixtures.
For a live check, start with `awake status` off. In tmux press `prefix a`
to turn it on, off, then on again. The 󰛐 should appear or disappear as each toggle
succeeds, without waiting for the next status tick. Check from another
session or SSH connection that `awake status` says on and the lock is sleep-only:

- Linux: `systemd-inhibit --list --who=awake` lists a blocking `sleep` lock.
- macOS: `pmset -g assertions` lists `PreventUserIdleSystemSleep` for the PID
  from `pgrep -u "$UID" -fx 'awake:caffeinate -i'`.

Run `awake` there. The indicator and that lock should disappear, leaving
unrelated locks alone. With no other idle inhibitors, the display still
blanks and locks on the usual schedule while `awake` is on.

On macOS, enable Mini Caffeine and run `caffeinate -i -t 30` in another
pane. Check that both appear in `awake status` and that toggling `awake`
twice leaves both alone. After the timeout only Mini should remain; stop
it in Mini and the indicator should disappear, even during a Pi turn.

## Install

`scripts/install` applies the repo to the machine. It's safe to rerun:

1. **Submodules.** `git submodule update --init --recursive --checkout` checks
   out the pinned revisions before any links or builds. If this fails, `install`
   stops without applying the configs.
2. **Links.** The `links` table in `install` has one row per link: platform,
   path in the repo, path under `~`. It covers every config directory and
   every command in `~/.local/bin` (already on the Zsh PATH). A missing link
   is made. A link that points elsewhere in this repo is repointed, so moving
   a component only needs its row changed. Anything else at a destination is
   a conflict: it is reported and left alone.
3. **Build.** `notifi`, and on Linux `wall_select` and `waybar_media`, are
   built with `cargo build --release --locked`. On macOS the installer also builds,
   signs and registers the Swift notification helper linked at `~/Applications/Notifi.app`.
4. **Theme.** `theme` renders the generated files.

The exit status is 1 if a step failed, a conflict remains or a row's source
is missing.

`scripts/install --check` changes nothing. It reports submodules that aren't
at their pinned revisions, links `install` would make, conflicts and stale
generated files, and exits 1 if there are any.

**After a pull.** `install` links `hooks/apply` into `.git/hooks` as
`post-merge`, `post-checkout` and `post-rewrite`, so git reruns it after a
pull, a rebase or a branch switch. Run it by hand once per clone; after that
a new row or template arrives with `git pull`. The hooks do nothing in linked
worktrees, and `install` leaves them out when `core.hooksPath` is set.

**Per-machine exceptions.** To keep a file of your own where the table wants
a link, list the destination in the untracked `scripts/install.skip`, one per
line (`#` starts a comment):

```
~/.zshenv   # sources ~/.cargo/env first
```

`install` doesn't remove links: after deleting a row, remove its link by hand
on each machine.

## Dependencies

Commands are Zsh scripts, except `dev-sync`, `mem` and `idea` (Python 3.9+ and Git),
`pi-check` (Node.js), `tmux-sessionizer` (Bash), and `notifi`,
`wall_select` and `waybar_media` (Rust, built with cargo). They use clang-format,
clang-tidy, fzf, and `$EDITOR` (default nvim). `awake` needs systemd
(`systemd-run --user`, `systemd-inhibit`) and jq on Linux. `notifi` needs tmux at runtime,
and for desktop delivery either the Swift helper (Xcode Command Line Tools) and
Ghostty 1.4+ on macOS or
`notify-send`, Ghostty, Hyprland and dunst on Linux. `wall_select` needs Hyprland,
`awww`, CaskaydiaCove Nerd Font and fontconfig (`fc-match`) at runtime. Its
colors come from a theme template, and `WALL_SELECT_TRACE=1` logs startup
timings. `waybar_media` links libdbus (the `dbus` package), which it also
needs, with `pkg-config`, to build.
