# Language support

## Definitions and diagnostics

`grd` jumps to a definition. [lsp.lua](../../lua/plugins/lsp.lua) enables the
servers; install executables externally on Neovim's `$PATH`. For missing
results, check `:set filetype?` and `:checkhealth vim.lsp` in the project.

- `lua_ls` gets Neovim API types from `$VIMRUNTIME`. For `luau_lsp`, see below.
- `ocamllsp` comes from the active opam switch. `.mli`, `.mll`, `.mly` map to
  `ocamlinterface`, `ocamllex`, `menhir` for the right parser and LSP language
  ID. Interfaces reuse OCaml [file settings](../../ftplugin/ocamlinterface.lua)
  and [indentation](../../indent/ocamlinterface.lua) separately: the indent
  loader runs later and undoes indent settings from the ftplugin.
- Java uses `jdtls` (AUR `jdtls`). Each root gets its own `-data` workspace
  under `$XDG_CACHE_HOME/jdtls/workspace` (default `~/.cache/jdtls/workspace`)
  to avoid lock contention and shared indexes across projects.
- Also enabled: `ts_ls`, `eslint`, `rust_analyzer`, `pyright`, `neocmake`
  (`neocmakelsp stdio`), [clangd](cpp.md) and [markdown_oxide](markdown.md).

## Roblox types, hover docs and module resolution

Install `luau-lsp` and `rojo` with Rokit. Download from
[luau-lsp](https://luau-lsp.pages.dev/) into `stdpath("data")/luau-lsp/`:

- `type-definitions/globalTypes.None.d.luau` as `globalTypes.d.luau`
- `api-docs/en-us.json` as `en-us.json`

Keep these outside projects. Refresh in place and restart the LSP for updates;
restart Neovim after first adding files as `lsp.lua` checks them at startup.
For instance and module resolution, run
`rojo sourcemap --include-non-scripts --watch -o sourcemap.json` in the Rojo
root. The server watches that file, so its root markers prefer the Rojo
project over a parent Git repo.

## Completion, signature help and snippets

[Blink](../../lua/plugins/blink.lua) offers LuaSnip, LSP, path, buffer and
[vault tag](markdown.md) completions. Local overrides disable Blink's Tab
and Ctrl-K mappings, leaving Ctrl-K for snippets. Ctrl-S toggles signature
help; it doesn't pop up on its own.

[LuaSnip](../../lua/plugins/luasnip.lua) loads Lua definitions from
`snippets/<filetype>.lua` when that filetype first opens. In Insert or Select,
Ctrl-J/K jump forward/back and Ctrl-N/P cycle choices. Try a Markdown `bold`
snippet to check that switching styles preserves the text.

## Syntax highlighting and sticky scope headers

[Tree-sitter](../../lua/plugins/treesitter.lua) installs parsers and starts
on `FileType`. After `UIEnter`, it precompiles queries one at a time for
languages inferred from project markers in the working directory or its parents.
This avoids blocking the first file open (previously ~400 ms for C++).
[Tree-sitter context](../../lua/plugins/treesitter_context.lua) pins up to
three lines of enclosing scope. Use `:Inspect` to distinguish parser captures
from LSP semantic tokens before changing [highlight styles](../../../theme/docs/features/nvim.md).
