# Claude Code and shared skills

[Pi configuration and tools](../../pi/docs/features/README.md) have their
own map. These resources are linked individually by [install](../../scripts/install).

## Global instructions and experiments

Keep [Pi’s global instructions](../../pi/config/global.md) (installed as
`~/.pi/agent/AGENTS.md`) separate from [Claude’s](../../claude/CLAUDE.md).
Before changing Claude's, read the [eval rules](../../evals/AGENTS.md)
and compare against the incumbent in [global instructions](../../evals/suites/global-instructions/README.md).
[Runner and suites](../../evals/README.md) include the [skel experiment](../../evals/suites/skel/README.md).
**No live evals without explicit approval.**

## Skills and visibility

[Skill catalog](../../skills/README.md) → each skill's instructions and
templates. Don't expose the whole submodule. In Pi, list individual paths in
[settings](../../pi/config/settings.json) and update [pi-check](../../scripts/pi-check/pi-check.mjs)
discovery expectations. `brainstorm`, `dev-memory` and `save-idea` can be
selected automatically; others require `/skill:name`. Keep `socratic-tutor`
Claude-only. Both harnesses append arguments when there's no placeholder.

For Claude add only the wanted links in the installer; `~/.claude/skills`
itself stays a real directory for Claude's synced skills. Verify links with
`scripts/install --check` and Pi discovery with [pi-check](../../pi/AGENTS.md#verify).

## Claude settings and delegation

- [settings.json](../../claude/settings.json) → [status line](../../claude/statusline.sh),
  [agent notifications](../../scripts/notifi/docs/features/lifecycle.md#claude-code), [sleep protection](../../hypr/idle.md#which-lock)
  and [palette overrides](../../theme/docs/features/apps.md#gotchas).
  [Attributes](../../.gitattributes) select the [Git clean filter](../../git/config):
  jq sorts keys and drops `model` and `modelSettings` so interactive choices
  stay local. Check `git check-attr filter -- claude/settings.json` and
  `git diff -- claude/settings.json`; don't replace the working file with
  the normalized version.
- [general-purpose](../../claude/agents/general-purpose.md) overrides the
  built-in for edits (Opus, six tools); [scout](../../claude/agents/scout.md)
  is read-only (Sonnet). Neither inherits the session model.
- [Context-free chat](../../claude/cfc.settings.json) disables Claude auto
  memory in the empty `~/cfc` [sessionizer project](../../tmux/README.md#switch-or-create-a-project)
  so one discussion doesn't inform the next. [Pi idea suggestions](../../pi/docs/features/memory.md#complete-an-idea-path)
  there are editor-only.
