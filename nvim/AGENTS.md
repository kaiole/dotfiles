# Neovim

Plain Lua, Neovim 0.12+, leader `<Space>`. This directory is live at
`~/.config/nvim`. Start with the [feature map](docs/features/README.md).

## Startup and changes

- [init.lua](init.lua) sets the order. Plugins load at startup, not lazily
  (snippet files load per filetype). Options and package registration come
  before plugin setup, `config.theme.apply()` before Markdown rendering and
  completion, and [generic maps](lua/config/map.lua) last. Check this order
  for overrides. Read the [theme guide](../theme/AGENTS.md) before color changes.
- Use built-in `vim.pack` only, not lazy.nvim, packer or Mason. Register in
  [pack.lua](lua/config/pack.lua), add `lua/plugins/<name>.lua`, require it
  in `init.lua` and commit [the lockfile](nvim-pack-lock.json) with plugin
  changes. `vim.pack` ignores `build`: use the `PackChanged` hook **before**
  `vim.pack.add` to catch first installs. It runs `make` for fzf-native
  and `:TSUpdate` on nvim-treesitter updates.
- Keep plugin maps with the plugin. Use `FileType` and buffer-local maps
  for filetype shortcuts. Register general commands in [cmds.lua](lua/config/cmds.lua)
  and put reusable actions in [actions/](lua/config/actions/).

## Verify

Run `./check` at the repo root. From `nvim/`:

- `stylua --check .` (StyLua defaults, tabs).
- `nvim --headless -u NONE -l tests/<name>.lua` for a focused test; see
  the feature pages for names and prerequisites.
- With the live config installed: `nvim --headless +qa` for startup errors,
  then `:checkhealth` in Neovim. Normal startup can install plugins and parsers.
