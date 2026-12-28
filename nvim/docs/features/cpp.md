# C and C++

## Switch between header and source

[cpp.lua](../../lua/config/cpp.lua) maps `<leader>hd` to switch in place
and `<leader>hs` to focus a visible counterpart or open a vertical split
(header left, source right). These are buffer-local for C, C++, Objective-C
and Objective-C++.

Only open existing files. Try clangd's `textDocument/switchSourceHeader`
first, then an adjacent file with the same stem and `.cpp` or `.hpp`.
A late reply must not redirect another window or buffer. The
[navigation tests](../../tests/cpp.lua) cover missing files, split reuse
and a stubbed clangd, including a stale path.

## Start a competitive programming problem

[`:Whitebox <directory>`](../../lua/config/cmds.lua) creates the directory
if needed, writes a [starter main.cpp](../../lua/config/actions/comp_prog.lua),
opens it and changes Neovim's working directory there. Protect the target:
refuse unsaved edits to that buffer and create the file exclusively, even
for a dangling symlink. See the [overwrite tests](../../tests/whitebox.lua).

For a full project, the [C++ baseline](../../../skills/cpp-base/template/)
is outside Neovim. Inspect the project's own clang configs, CMake presets
and `./check` for active policy; they may differ from the template. See
[formatting](formatting.md) for `gw`.

## Indexing, diagnostics and highlighting

[clangd](../../lua/plugins/lsp.lua) uses `--log=error` because default info
logging bloats `lsp.log`, and `-j=2` to reduce peak indexing memory at the
cost of a slower first index. For ROS generated headers and compile commands
see the [container build notes](../../../scripts/tmux-sessionizer/ROS.md).

Check `:InspectTree` for parse errors first. The installed parser has been
seen to misparse C++23 `if consteval`/`else` bodies; a palette change can't
fix that. [C++ queries](../../after/queries/cpp/highlights.scm) extend
[Tree-sitter](languages.md), giving specific keywords priority 130 over
clangd tokens without recoloring unrelated builtins. For styles, see the
[theme guide](../../../theme/docs/features/nvim.md).

[theme_cpp.lua](../../tests/theme_cpp.lua) checks [fixture roles](../../tests/fixtures/theme.cpp)
with and without semantic tokens. It needs the C++ parser, nvim-treesitter
queries and clangd. The test pins `safespace` without switching the live theme.
