# Editing, undo and the statusline

[Editor options](../../lua/config/set.lua) set relative line numbers, an
80-column guide, smart-case search and no wrapping by default. For tabs,
spaces and `gw`, see [formatting](formatting.md).

[Generic shortcuts](../../lua/config/map.lua):

- Ctrl-C escapes. `<leader>w` toggles wrapping in the current window.
- Ctrl-D/U scroll, Ctrl-O/I jump and `G` goes to a line, all centered.
  A single `:normal!` includes `zz` to avoid a frame of uncentered text.
  `n` and `N` also open folds at the search match.
- Visual `J`/`K` move and reindent selected lines. Keep these in `x`, not
  `v`: Select mode must still accept letters in snippet placeholders.
- `<leader>d` deletes without replacing the yank. `<leader>y` and
  `<leader>Y` use the [system clipboard](../../../docs/features/clipboard.md).

`<leader>u` opens or closes the undo tree and diff panel. Change the plugin
options (`g:undotree_*`) in [undotree.lua](../../lua/plugins/undotree.lua).
History survives restarts because `set.lua` enables `undofile` in Neovim's
usual `stdpath("state")/undo`, not because of the viewer. To check, save an
edit to a scratch file, reopen it in a fresh Neovim and inspect the tree.

## What do the Git counts mean?

[statusline.lua](../../lua/statusline.lua) is local code, not a plugin.
Diagnostics are per buffer, but the branch and counts cover the repository.
`+`/`-` count net line changes against HEAD (the empty tree before the first
commit). `~` counts modified or renamed files, not all dirty paths. A staged
edit undone in the working tree can show `~1` with no line changes.

Git runs in the background via `vim.system`. Each resolved root has a
cache and at most one queued refresh, so symlinked config paths work too. The
[Git segment tests](../../tests/statusline.lua) use Git in temporary repos.
