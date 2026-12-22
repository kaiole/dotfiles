# dev-sync

`~/dev-mem` is a standalone, private Git checkout for development notes.
Open the folder as a separate vault in Obsidian; no plugin is required.
Pi mirrors each checkout's path below `$HOME`, so `~/personal/pz` uses
`~/dev-mem/personal/pz/`. Move both directories when renaming a project.
Worktrees have their own notes. Keep the same layout on both machines.

## Setup

Use Git, Python 3.9+ and a Git identity. Configure noninteractive access to
an **otherwise empty, private** remote on the first machine. Check the vault
contents and history before publishing. Only the vault's `main` branch is
synchronized. Never point its `origin` at a project's repository.

```sh
cd ~/dev-mem
git remote add origin <private-url>
git push -u origin main
```

On the other machine, `git clone <private-url> ~/dev-mem`. Don't initialize
separate histories. The vault's `.gitignore` keeps Markdown and the ignore
policy, excluding `.obsidian/` and `.trash/`. The synchronizer snapshots all
non-ignored files, including deletions. Don't store secrets there.

Run `scripts/install` from dotfiles, then enable the five-minute fallback:

```sh
# Linux
systemctl --user daemon-reload
systemctl --user enable --now dev-sync.timer
# macOS
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.dev-sync.plist
```

The timer and Pi use the same `~/.local/bin/dev-sync`. Run `dev-sync` manually
on the departing machine and then on arrival for an immediate handoff. Check
that each reports `synchronized`; a background run is not a delivery receipt.

## Operation and recovery

- After displaying the prompt but before the first model request, Pi runs
  `dev-sync --refresh`: reuse a successful refresh less than 60 seconds old,
  otherwise snapshot and fetch without pushing. When Pi settles it runs
  `dev-sync` asynchronously, like the timer. `PI_OFFLINE=1`
  disables the Pi hooks' Git traffic, not the timer. A single lock in `.git`
  serializes all runs. The timestamp is also shared across sessions.
- Without a reachable origin the snapshot remains local. A rejected push is
  never forced. Retry with `dev-sync`. If another edit arrived during fetch,
  the next run snapshots it before trying to apply remote changes again.
- Disjoint changes combine using a temporary Git index, not a rebase of live
  files. If both sides changed the same path differently, even on separate
  lines, **publication of the entire vault pauses**. `dev-sync` lists the
  paths. The checkout still shows your version and `origin/main` has theirs.
- For manual resolution, close active Pi runs and pause the timer. In
  `~/dev-mem`, inspect `git status`, `git log --left-right main...origin/main`
  and `git diff main origin/main`. With a clean checkout, run
  `git merge --no-commit --no-ff origin/main`. Review even clean text merges
  against both versions. Resolve, stage and commit, or `git merge --abort`.
  Run `dev-sync` and resume the timer. Never use a forced push to resolve it.

Exit codes: 0 success, 1 local failure, 2 remote unavailable or rejected,
3 conflict or pending manual operation, 4 not a configured vault checkout,
5 busy or changed during sync. Check Linux timer output with
`journalctl --user -u dev-sync.service`.

Run `python3 scripts/dev-sync/test_sync.py` for isolated two-machine tests
using local disposable repositories only.
