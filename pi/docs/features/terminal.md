# Terminal and sessions

## Drafts and navigation

[Key overrides](../../config/keybindings.json) include `ctrl+p`/`ctrl+n`
for selection and `ctrl+y` as an alternative to Tab. Extensions supply
these shortcuts:

- `ctrl+g` opens the draft in a [tmux split](../../picosystem/split-editor/README.md)
  ([configured](../../config/split-editor.json) for nvim at 50%). `:wq`
  replaces the draft, `:cq` keeps the original.
- `ctrl+f` opens [tmux-sessionizer](../../../scripts/tmux-sessionizer/tmux-sessionizer)
  from [inside tmux](../../picosystem/tmux-sessionizer/index.ts).
- `ctrl+b` [browses the fullscreen transcript](../../picosystem/browse/index.ts)
  with Vim motions. `/` searches, `n/N` repeat, `v/V` select, `y` copies,
  `G` resumes following output and `q` returns to the draft. See
  [clipboard routing](../../../docs/features/clipboard.md) for where copies go.

Keep private Pi TUI dependencies in [viewport.ts](../../picosystem/browse/viewport.ts).
After Pi upgrades, use the [fullscreen probe](../../../scripts/pi-check/probe.ts)
via [pi-check](../../AGENTS.md#verify) as well as the [browser and motion tests](../../picosystem/browse/test/).

## Footer and usage

The [footer](../../picosystem/footer/index.ts) puts the agent on the left and
the workspace on the right. The first row shows the model’s display name
(falling back to its ID), thinking level and extension statuses opposite
the path, branch and session name. For active
[subagents](../../picosystem/delegate/README.md), `󱚝 2` means two running;
`+3 queued` means three more waiting.

For [interactive threads](../../picosystem/threads/README.md),
` 1 running · 2 queued · 1 unread` counts unfinished direct children by
state and messages still to deliver. A received report awaiting settlement
isn't unread. Passive progress and intervention notices don't count. Look
for `blocked` or `interrupted` if work stops. The section disappears when
there’s nothing outstanding. The spinner covers local work. Use `/threads`
for the whole tree, including offline work.

The second row shows context and Codex usage opposite the [Git diff](../../picosystem/footer/diff.ts).
The diff counts tracked changes against HEAD across the repo (staged and
unstaged together), not untracked files. It refreshes on startup, branch
changes, tool completion and turn settlement, and disappears when clean.

[Codex limits](../../picosystem/footer/usage.ts) come from HTTP headers or
stream events. A weekly reset shows its local date until the day it resets,
then its local time, even when the week is the only window. Five-hour
windows always show the time. The dashboard fallback uses stored,
unexpired OAuth without renewing tokens or running API-key commands. It never
blocks a turn; `PI_OFFLINE=1` disables it. See the [usage tests](../../picosystem/footer/test/usage.test.ts).

## Save a temporary chat

`⸸` marks an ephemeral session, e.g. [`qpi`](../../../zsh/.zshrc)
(`pi --no-session`). [`/immortalize [name]`](../../picosystem/immortalize/index.ts)
waits for idle, saves the conversation and switches to the saved session.
On an already saved session it reports the path or changes the name.

The last physical entry determines which branch Pi reopens. Append an
anchor at the active leaf before [publishing the snapshot](../../picosystem/immortalize/session-file.ts)
without replacing an existing file. See the [snapshot tests](../../picosystem/immortalize/test/session-file.test.ts);
`pi-check` also verifies that the session ID and conversation survive the switch.
