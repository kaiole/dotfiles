# Neovim features

These pages describe the current setup. Use the linked source for exact
modes and overrides, and the [Neovim guide](../../AGENTS.md) for startup,
adding plugins and running tests. `<leader>` is Space.

- [Editing and undo](editing.md) — move lines, center jumps, wrap text,
  recover changes, read Git and diagnostic counts in the statusline.
- [Find files and switch projects](navigation.md) — Telescope search, hidden
  files, Oil directory edits, command center and Ctrl-F in ROS panes.
- [Format code or prose](formatting.md) — indentation while typing vs `gw`,
  external tools, project defaults and the `.ocamlformat` snippet.
- [Language support](languages.md) — definitions, diagnostics, completion,
  snippets, signature help, Roblox types, syntax and sticky scope headers.
- [Markdown and Obsidian](markdown.md) — render notes, complete tags and
  wiki links, rename a note without breaking references.
- [C and C++](cpp.md) — switch or split header/source, start a problem with
  `:Whitebox`, diagnose clangd and incorrect highlighting.

## Shared behavior

- [Clipboard](../../../docs/features/clipboard.md) — yank and paste in tmux,
  locally or over SSH; [provider](../../lua/config/clipboard.lua) and
  [stubbed copy/paste tests](../../tests/clipboard.lua).
- [tmux sessionizer](../../../tmux/README.md) — project picker and presets.
- [Neovim theme](../../../theme/docs/features/nvim.md) — palette roles,
  plugin highlights, transparent windows and live reload.
