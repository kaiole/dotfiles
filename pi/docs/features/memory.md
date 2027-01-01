# Private development memory and idea completion

Pi advertises local effort names to the model. Ideas stay in the editor.
Neither lookup reads note contents or creates a workspace. The
[dev-memory skill](../../../skills/dev-memory/SKILL.md) handles reading and
updating efforts; the [save-idea skill](../../../skills/save-idea/SKILL.md)
records ideas on request. See [private notes](../../../scripts/dev-sync/README.md)
for vault setup, `dev-sync --enable` per checkout (including upgrades), CLI
commands, sync policy and recovery.

## Project and effort index

[The extension](../../picosystem/dev-memory/index.ts) mirrors the canonical
Git worktree root relative to home under `~/mem/dev/<project>/`. Outside
Git it uses the canonical launch directory. Worktrees have separate notes.

- Skip indexing and sync at home itself, outside home, in the vault or its
  aliases, or if `~/mem` is missing or symlinked.
- A missing mirror is safe to advertise for the skill to initialize. Never
  traverse symlinks under the vault. If `dev` or any project path component
  contains `README.md` or `.note.md`, don't advertise the workspace: the
  CLI marker reserves a note even before its README exists. Dangling links
  also count as boundaries.
- List at most 32 direct, slug-named effort directories with a regular
  `README.md` and no `.trash.md` (even a dangling link counts as trash).
  The index doesn't read or require `.note.md`. Names are identifiers, not
  instructions.

## What reaches the model

After Pi displays the submitted prompt, the first `context_with_system`
hook of a run waits for `~/.local/bin/dev-sync --refresh`. Reuse this
request-only snapshot across tool calls and retries; don't save it in the
transcript. Final `agent_settled` starts `dev-sync` without waiting. The
CLI owns locking, timeouts and the refresh window. [Native agent](../../picosystem/harness/README.md)
turns skip this lookup and sync; they don't take Pi's system prompt.

`PI_OFFLINE=1` skips both sync hooks but permits the local index. Offline
names may be stale. Busy or failed refreshes withhold names; unconfigured
sync suppresses the section. The footer warns on offline, error or conflict
without showing Git output. A known conflict also tells the model not to
rely on or update notes; a busy or failed attempt can't clear it.

## Complete an idea path

In the interactive editor use `@` or `@<prefix>` to match a slug or
project-qualified name. Selecting an idea inserts only its absolute
`README.md` path. It never submits the draft or puts the list into context.

- In `~/cfc`, ideas come first. Bare `@` there lists all active ideas in a
  scrollable menu. Other lookups show up to 20 matching ideas.
- Elsewhere, native files come first, then current-project ideas, then
  others. Use `@./`, `@../`, `@~/`, `@/` or `@"` for explicit file paths.
  Existing directories like `@src/` also stay native; use the slug if a
  project prefix collides.

[The editor provider](../../picosystem/dev-memory/ideas.ts) calls
`~/.local/bin/idea list --json` only on demand. The CLI checks paths and
regular READMEs and returns active directories relative to `~/mem/ideas`,
e.g. `["cfc/audio-engine", "dotfiles/skills/sync"]`. Cache results and
failures for two seconds. Native file completion still works on errors.

## Verify

Run `npm test` in [picosystem/dev-memory](../../picosystem/dev-memory/).
The [index and sync tests](../../picosystem/dev-memory/test/dev-memory.test.ts)
and [completion tests](../../picosystem/dev-memory/test/ideas.test.ts) use
temporary homes, a fake `dev-sync` and a stub `idea` command offline.
