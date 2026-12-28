# Find files and switch projects

[Telescope](../../lua/plugins/telescope.lua) owns the pickers. After `<leader>`:

| Keys | Search |
| --- | --- |
| `ff` / `fd` | Files / directories (including `./` for the working directory) |
| `gr` | Text with live grep (`rg`) |
| `gf` / `gs` | Git files / status |
| `ht` / `vd` | Help tags / diagnostics |

For missing files, check `fd` (`fdfind` on Debian/Ubuntu, including the ROS
container) and `.gitignore` first. `ff` includes dotfiles but excludes `.git`
and listed binary extensions regardless of case. Those filters aren't global.
If the native fzf sorter fails to load, Telescope warns and falls back to Lua;
check the [build hook](../../lua/config/pack.lua).

Selecting a directory opens [Oil](../../lua/plugins/oil.lua), the default
explorer. `<leader>nw` opens the parent directory. Hidden entries are visible;
simple edits skip confirmation. For [note renames](markdown.md), use `grn`
instead of Oil to keep links up to date.

[Command center](../../lua/plugins/command_center.lua) configures a separate
local plugin. Its behavior lives in `~/personal/vibes/command-center`; if
that checkout is absent, startup skips it.

## Ctrl-F doesn't open the project picker

[map.lua](../../lua/config/map.lua) sets up [sessionizer.lua](../../lua/config/sessionizer.lua).
Normal-mode Ctrl-F launches `~/.local/bin/tmux-sessionizer`. If unavailable,
use tmux prefix Ctrl-F; see the [sessionizer guide](../../../tmux/README.md).

In [ROS distrobox panes](../../../scripts/tmux-sessionizer/ROS.md), host tmux
intercepts the key because Neovim can't run the host script. Neovim marks
`$ROS_TMUX_STATE/nvim-normal` only in normal mode (`n` or `nt`), clears it
on suspend or exit and resyncs on resume. The [mode tests](../../tests/sessionizer.lua)
drive a child Neovim without a real container.
