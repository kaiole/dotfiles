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
- `ctrl+b` [browses the fullscreen transcript](#browse-the-transcript).
- `shift+tab` cycles [native Codex effort](../../picosystem/harness/README.md#codex-controls)
  in the idle editor when `(CDX)` is selected. It follows Pi's thinking
  shortcut and leaves the draft intact.

## Browse the transcript

Press **Ctrl+B** to pause following output. [Browse](../../picosystem/browse/index.ts)
works on rendered rows, including wraps. `q` returns to the draft; `Esc` or
`Ctrl+C` cancels a pending command, search or selection without quitting.

| Keys | Action |
| --- | --- |
| `h j k l`, `0 ^ $` | Move by character or row; go to the start, first nonblank or end of the row |
| `w b e`, `W B E` | Move by word; uppercase treats paths and other nonblank runs as one word |
| `f F`, `t T`, then a character | Find forward/backward on this row, or stop just short; `;` repeats, `,` reverses |
| `{ }`, `Ctrl+U` / `Ctrl+D` | Jump by paragraph or half a page |
| `gg`, `G`, `42G` | Jump to the start, resume following at the end, or go to row 42 |
| `zt zz zb` | Put the cursor row at the top, middle or bottom of the view |
| `/`, `?` | Preview a literal search forward or backward. Uppercase in the query makes it case-sensitive. Enter accepts |
| `*`, `#`, `n`, `N` | Find the word under the cursor forward/backward; repeat the last search in the same/opposite direction |

**Fuzzy search:** press **Ctrl+P** in browse mode and type part of a line.
The [picker](../../picosystem/browse/picker.ts) ranks nonblank rows, newest
first on ties. Move with ↑/↓ or Ctrl+P/Ctrl+N; Enter jumps to the selected
row, Esc cancels. This keeps the previous `n`/`N` search. Reopen the picker
to include new output.

**Copy:** `yy` copies one row, `3yy` copies three. Combine `y` with a motion
(`yw`, `y$`, `yG`) or use `v` / `V` to select characters / rows, `o` to
swap ends and `y` to copy. Counts work with motions too, e.g. `2f:`.
[Text objects](../../picosystem/browse/objects.ts) work after `y` or in a
selection: `yiw` copies a word, `yiW` a nonblank run, `yi"` the contents of
quotes and `ya(` a pair of parentheses with its contents. Use `i` for inside
or `a` for around words, single/double quotes, backticks and `() [] {} <>`.
See [clipboard routing](../../../docs/features/clipboard.md) for where copies go.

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
for `blocked` or `interrupted` if work stops. `2 nested · ↳ 3 workers` adds
two deeper threads and three headless calls queued or executing below you,
not your own subagents. The section disappears when
there’s nothing outstanding. The spinner covers local work. Use `/threads`
for the whole tree, including offline work.

[Native Codex](../../picosystem/harness/README.md#codex-controls) uses
that same model slot: `󱐋 GPT-6.3 Astra (CDX) · persistent`. The bolt means
Fast; `persistent` is the native reasoning effort. Unknown settings stay
blank or say `Default` until you choose them or Codex reports them. Use
`/harness status` for history, live activity and the underlying settings.

The second row shows context and Codex usage opposite the [Git diff](../../picosystem/footer/diff.ts).
For native Codex, `2% [2.1k/100k]` compares the last reported model call
with its window, not cumulative usage or guaranteed space remaining.
The meter and account limits use only values reported by that agent.
Pi's placeholder window and separately signed-in account aren't used.
The diff counts tracked changes against HEAD across the repo (staged and
unstaged together), not untracked files. It refreshes on startup, branch
changes, tool completion and turn settlement, and disappears when clean.

[Codex limits](../../picosystem/footer/usage.ts) come from HTTP headers or
stream events for the regular provider, or quota updates for native Codex.
A weekly reset shows its local date until the day it resets, then its
local time, even when the week is the only window. Five-hour windows
always show the time. Only the regular `openai-codex` provider uses the
dashboard fallback, with stored, unexpired OAuth. It never renews tokens,
runs API-key commands or blocks a turn; `PI_OFFLINE=1` disables it.
See the [usage tests](../../picosystem/footer/test/usage.test.ts).

## Save a temporary chat

`⸸` marks an ephemeral session, e.g. [`qpi`](../../../zsh/.zshrc)
(`pi --no-session`). [`/immortalize [name]`](../../picosystem/immortalize/index.ts)
waits for idle, saves the conversation and switches to the saved session.
On an already saved session it reports the path or changes the name.

The last physical entry determines which branch Pi reopens. Append an
anchor at the active leaf before [publishing the snapshot](../../picosystem/immortalize/session-file.ts)
without replacing an existing file. See the [snapshot tests](../../picosystem/immortalize/test/session-file.test.ts);
`pi-check` also verifies that the session ID and conversation survive the switch.
