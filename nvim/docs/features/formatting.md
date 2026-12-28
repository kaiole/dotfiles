# Format code or prose

[Indentation while typing](../../lua/config/set.lua) defaults to two spaces,
four for C and C++. That doesn't set formatter policy.

Normal or Visual `gw` runs [Conform](../../lua/plugins/conform.lua)
synchronously, with LSP formatting as a fallback. There's no format-on-save.
Check `:set filetype?` and `:ConformInfo` in the affected buffer, then try
`gw` and inspect the diff. Formatters are external; check Neovim's `$PATH`
except where the command is pinned.

| Filetype or language | Formatter and policy |
| --- | --- |
| C, C++ | clang-format `-style=file`, LLVM fallback; check the [project's own files](cpp.md) |
| JS, TS (including React), Markdown, MDX, JSON, HTML, CSS, YAML | `~/.npm-global/bin/prettier`, `--prose-wrap always --ignore-path /dev/null`; `.mdx` maps to `markdown.mdx` with the MDX parser |
| CMake, Rust | `cmake-format`, `rustfmt` respectively |
| Lua, Luau | StyLua |
| Python | `ruff format`; [user fallback](../../../ruff/ruff.toml) sets 80 columns only without a project Ruff config |
| sh, Bash | `shfmt` |
| OCaml `.ml` and `.mli` | `ocamlformat`; Conform passes `--enable-outside-detected-project` |
| dune | `dune format-dune-file` |
| Java | No Conform entry; uses [jdtls](languages.md) when attached |

To start a `.ocamlformat`, expand `ofmt` from [conf.lua](../../snippets/conf.lua).
The [filetype mapping](../../lua/plugins/lsp.lua) selects `conf` for that
filename. The snippet pins the version, uses the default profile, breaks each
match case onto its own line and adds `;;` after multiline top-level bindings.
