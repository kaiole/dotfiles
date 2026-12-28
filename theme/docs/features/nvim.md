# Neovim highlights

nvim uses this repo's own colorscheme, [palette.lua](../../../nvim/colors/palette.lua) (`:colorscheme palette`), with no colorscheme plugin.
- [config/theme.lua](../../../nvim/lua/config/theme.lua) loads the active palette; `apply()` sets the colorscheme and `reload()` re-applies it live (`theme set` calls it on running servers). It saves plugin default links and restores them **only** for groups still empty after reapplying the scheme.
- `palette.lua` is one table, `groups`, of `GroupName = { fg = c.<key>, bg = c.<key>, bold = true, link = "Other" }`, in sections: editor UI, diagnostics, spelling, diff, treesitter captures, LSP semantic tokens, filetype syntax, then one `-- Plugin: <name>` section per plugin. Use only `c.<key>` values, never hex.
- Leaving out `fg` or `bg` means none, so the terminal background shows through.
- **Styling a new plugin:** list its groups with `:filter /^<Prefix>/ highlight` (plugins usually set `default = true` links to core groups, which already follow the palette). Only add a `-- Plugin: <name>` section for groups that need to differ from those defaults.
- **A group set to `{}`** gets overridden by the plugin's default link, which the plugin sets after the colorscheme loads. To force it empty, clear it again after the plugin's setup in `vim.schedule`, as in [render-markdown](../../../nvim/lua/plugins/render_markdown.lua).

The UI is intentionally transparent: keep `NormalFloat`, `FloatBorder`
and Telescope backgrounds clear. If a reload fixes a bad initial style,
check plugin setup order in [init.lua](../../../nvim/init.lua). Compare
startup and `:colorscheme palette` in a running editor; for C++ captures
see the [highlight test](../../../nvim/tests/theme_cpp.lua) and
[its prerequisites](../../../nvim/docs/features/cpp.md#indexing-diagnostics-and-highlighting).
