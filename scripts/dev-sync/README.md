# Private notes

[Commands and retention](#everyday-use) · [Setup and upgrades](#setup) ·
[Offline, conflict or failed handoff](#operation-and-recovery) ·
[Pi effort discovery and idea completion](../../pi/docs/features/memory.md)

One private Git checkout, two independent collections:

```text
~/mem/
  ideas/cfc/audio-engine/README.md
  ideas/dotfiles/skills/idea-picker/README.md
  dev/dotfiles/skills/idea-picker/README.md
  dev/dotfiles/skills/idea-picker/checks.md
```

Each note is a directory with a required `README.md` and optional supporting
Markdown. Its location never changes with status. Both collections mirror
the canonical Git worktree root relative to home, or the launch directory
outside Git. Worktrees have distinct notes. Keep checkout paths consistent
across machines; manually move the corresponding mirrors when renaming a
project. A machine without a project still syncs its notes.

## Everyday use

[One CLI](mem) selects the collection by executable name.
[Shared vault rules](vault.py) define note boundaries and trash expiry.
[Zsh shortcuts and completion](../../zsh/README.md#memory-commands) delegate
to the CLI. This isn't the [floating tmux note](../../tmux/README.md#floating-notes-and-shortcuts).

- Ask to save an idea or use [`/skill:save-idea`](../../skills/save-idea/SKILL.md). In Pi, type `@` or `@audio`
  to browse active ideas. In `~/cfc` ideas appear before files. Elsewhere
  file suggestions come first and local project ideas outrank other ideas.
  Only the chosen README path enters the draft. A session doesn't get a list
  of your other ideas.
- Pi advertises only the current project's active development effort names.
  The [dev-memory skill](../../skills/dev-memory/SKILL.md) reads and updates them.
- `idea new SLUG` and `mem new SLUG` reserve a new folder from the project
  and print the absolute path **to write**. Use a short kebab-case slug.
  The command writes the folder marker. Add the README to list the note.
- `idea list` and `mem list` show active names. Add `--all` for statuses
  including trash, or `--json` for active identifiers. Names are relative
  to the collection, like `cfc/audio-engine`. A unique slug suffices.
  Tab completes eligible names and disambiguates duplicates.

| Anywhere | In `~/mem` or below | Effect |
| --- | --- | --- |
| `idea keep NAME` | `keep NAME` | Mark active, restarting the 30-day clock even without an edit. |
| `idea start NAME` | `start NAME` | Set the rough draft aside indefinitely. No project association or dev note is created. |
| `idea scrap NAME` | `scrap NAME` | Trash an idea, including one that's archived or started. |
| `mem retire NAME` | `retire NAME` | Trash a development effort. Efforts never expire from inactivity. |
| `mem restore NAME` | `restore NAME` | Undo trash in either collection. Qualify duplicates with `ideas/` or `dev/` before the project path. |

`idea restore` searches just ideas. Trash commands prompt unless given
`--yes`. Restoring an unstarted idea makes it active again; started ideas
stay started until you use `keep`.

Archive is a view, not a scheduled move. Unstarted ideas with no changes in
30 days drop out of the active list. Activity includes edits to supporting
files, measured by Git commit time plus pending local edits, not filesystem
timestamps. The commands own `.note.md` (entry point and state) and
`.trash.md` (UTC trash time) inside individual folders. Leave those files
to the commands. Restore rewrites the entry marker so a concurrent purge
conflicts instead of silently discarding the restore.

The next **full sync** after 30 days in trash removes the note's tracked
files from disk after fetching and integrating remote changes. Offline runs
and refreshes don't purge. Git retains history. Ignored files aren't deleted.

## Setup

Use Git, Python 3.9+, a Git identity and noninteractive access to a dedicated
**private** remote. Never point this checkout at a source repository. Only
its `main` branch is synchronized. Don't store secrets: the synchronizer
snapshots all non-ignored files, including deletions.

For a fresh setup on the first machine, start with an empty private remote.
Create the checkout and commit the Markdown-only ignore policy before
enabling sync:

```sh
mkdir -m 700 ~/mem && cd ~/mem
git init -b main
printf '%s\n' '*' '!*/' '!*.md' '!/.gitignore' '/.obsidian/' '/.trash/' > .gitignore
git add .gitignore
git commit -m 'Track private Markdown notes'
git remote add origin <private-url>
git push -u origin main
```

On another machine, `git clone <private-url> ~/mem`. Don't initialize separate
histories. An optional Obsidian vault needs no plugin.

**Upgrading:** with agents and timers idle and no existing `~/mem`, rename
the standalone checkout with `mv ~/dev-mem ~/mem` on each machine. The old
Markdown-only policy already covers the new markers. Only the new `dev/`
and `ideas/` trees are indexed. Old paths and `~/vault/ideas` aren't imported
or removed. To carry an effort over, move its directory under `dev/` on
**one** machine and sync. On Linux retire the old `idea-archive.timer`
(`systemctl --user disable --now idea-archive.timer` before updating) and
remove obsolete links for that timer, service and command. The installer
doesn't remove links. Reopen shells and reload Pi.

Run `scripts/install` from dotfiles. **On each machine, including upgrades**,
check the private origin and run `dev-sync --enable`. This approves the
effective fetch and push URLs locally in `.git` without sending anything.
A new clone or changed origin needs fresh approval. Enable the five-minute
fallback if it's not already running:

```sh
git -C ~/mem remote -v
dev-sync --enable

# Linux
systemctl --user daemon-reload
systemctl --user enable --now dev-sync.timer
# macOS, once
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.dev-sync.plist
```

Run `dev-sync` manually on the departing machine and then on arrival for an
immediate handoff. Check that each reports `synchronized`; a background run
is not a delivery receipt.

## Operation and recovery

[dev-sync](dev-sync) owns approval, snapshots, whole-file reconciliation
and purge. The [Linux timer](../../systemd/dev-sync.timer) and
[service](../../systemd/dev-sync.service) or [macOS LaunchAgent](local.dev-sync.plist)
run the same full sync as a manual handoff.

- After displaying the prompt but before the first model request, Pi runs
  `dev-sync --refresh`: reuse a successful refresh less than 60 seconds old,
  otherwise snapshot and fetch without pushing. When Pi settles it runs
  `dev-sync` asynchronously, like the timer. `PI_OFFLINE=1` disables the Pi
  hooks' Git traffic, not the timer. A single lock in `.git` serializes
  sync and lifecycle changes across sessions.
- On macOS, if an SSH or tmux session lacks `SSH_AUTH_SOCK`, `dev-sync`
  looks up your GUI login's launchd SSH agent for fetch and push only.
  It leaves an existing agent (including a forwarded one) alone. The key
  must already be available to the agent for noninteractive use.
- Without a reachable origin the snapshot remains local. A rejected push is
  never forced. Retry with `dev-sync`. If another edit arrived during fetch,
  the next run snapshots it before trying to apply remote changes again.
- Partially staged edits to the same file can leave a third version only in
  the index. Finish staging or commit them before retrying; sync won't
  overwrite that version.
- Disjoint changes combine using a temporary Git index, not a rebase of live
  files. If both sides changed the same path differently, even on separate
  lines, **publication of both collections pauses**. `dev-sync` lists the
  paths. The checkout still shows your version and `origin/main` has theirs.
  Explicit note roots cannot nest and names must not collide on a
  case-insensitive filesystem. Resolve either collision by renaming a
  conflicting folder before retrying.
- For manual resolution, close active Pi runs and pause the timer. In
  `~/mem`, inspect `git status`, `git log --left-right main...origin/main`
  and `git diff main origin/main`. With a clean checkout, run
  `git merge --no-commit --no-ff origin/main`. Review even clean text merges
  against both versions. Resolve, stage and commit, or `git merge --abort`.
  Run `dev-sync` and resume the timer. Never force a push to resolve it.

Exit codes: 0 success, 1 local failure, 2 remote unavailable or rejected,
3 conflict or pending manual operation, 4 not a configured vault checkout,
5 busy or changed during sync. Check Linux timer output with
`journalctl --user -u dev-sync.service`.

Run `python3 scripts/dev-sync/test_sync.py` for [isolated two-machine tests](test_sync.py)
using local disposable repositories only.
