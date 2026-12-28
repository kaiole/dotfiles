# Scripts

[Install, update or skip links](#install) · [Dependencies and builds](#dependencies)
· [Run isolated checks](../docs/checks.md). Commands under `~/.local/bin`
normally have one directory per tool.

## Find a command

- [Switch or create tmux projects](../tmux/README.md#switch-or-create-a-project)
  — sessionizer, picker, presets and [ROS](tmux-sessionizer/ROS.md).
  [tmux-orphans](tmux-orphans/tmux-orphans) lists Linux `tmux-spawn-*.scope`
  processes with no direct child of a tmux server in the scope. Review first:
  `-k` sends TERM then KILL to listed PIDs, sparing clipboard owner `wl-copy`.
- [Keep the machine awake](#check-awake) · [agent notifications and tmux tree](notifi/README.md)
  (read [Speed](notifi/README.md#speed) before adding processes or waits)
  · [check Pi after upgrades](../pi/AGENTS.md#verify).
- [Save ideas and sync private development notes](dev-sync/README.md)
  — `idea`, `mem`, `dev-sync`, trash and timers. For **temporary** Markdown,
  [scratch](scratch/scratch) opens a new timestamped file under
  `/tmp/scratch-$USER` or reopens a named one ([completion](../zsh/completions/_scratch)).
- [Format C++](clang/cfmt) or [apply clang-tidy fixes](clang/tidy).
  These edit files; use disposable sources for tests.
- [Switch colors](../theme/docs/features/README.md), [pick wallpaper](../hypr/README.md#launchers-images-and-notifications),
  [show music or prune old recordings](../docs/features/apps.md#music-and-recordings).

## Check awake

[awake](awake/awake) or [tmux prefix a](../tmux/tmux.conf) toggles a
machine-wide **sleep-only** lock, not a blanking or screen lock. No timeout.
The Linux transient user unit `awake.service` lives outside pane/SSH scopes
and stops the holder and child together. On macOS, `awake:caffeinate`
distinguishes our holder without a pidfile. See [automatic agent locks and
idle suspend](../hypr/idle.md) for what else may prevent sleep.

On macOS, `awake status` lists the active sources, e.g. `awake: on (awake,
Mini Caffeine)`. Only the first is controlled by `awake` or `prefix a`.
The toggle reports its own lock, so the 󰛐 stays on if you release it while
Mini or a separate `caffeinate` is still preventing sleep. Pi, Claude,
display-only locks and unrelated system assertions don't count. This is
an indicator of manual locks, not a guarantee the machine will sleep.

Run `zsh scripts/awake/test.zsh` from the repo root for [status fixtures](awake/test.zsh).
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

[scripts/install](install) applies the repo to the machine. It's safe to rerun:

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

**After a pull.** `install` links [hooks/apply](hooks/apply) into `.git/hooks` as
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

Linking [systemd user units](../systemd/) doesn't activate them.
On Linux use `systemctl --user daemon-reload` then
`systemctl --user enable --now NAME.timer` after setup (especially
[private origin approval](dev-sync/README.md#setup)). Check with
`systemctl --user list-timers`.

## Dependencies

Commands are Zsh scripts, except `dev-sync`, `mem` and `idea` (Python 3.9+ and Git),
`pi-check` (Node.js), `media-clean` and `tmux-sessionizer` (Bash), and `notifi`,
`wall_select` and `waybar_media` (Rust, built with cargo). They use clang-format,
clang-tidy, fzf, and `$EDITOR` (default nvim). `awake` needs systemd
(`systemd-run --user`, `systemd-inhibit`) and jq on Linux. `notifi` needs tmux at runtime,
and for desktop delivery either the Swift helper (Xcode Command Line Tools) and
Ghostty 1.4+ on macOS or
`notify-send`, Ghostty, Hyprland and dunst on Linux. `wall_select` needs Hyprland,
`awww`, CaskaydiaCove Nerd Font and fontconfig (`fc-match`) at runtime. Its
colors come from a [theme template](../theme/templates/scripts/wall_select/colors), and `WALL_SELECT_TRACE=1` logs startup
timings. `waybar_media` links libdbus (the `dbus` package), which it also
needs, with `pkg-config`, to build.
