# Theme

Read the [color map](docs/features/README.md) for the relevant task.
Use **roles**, never raw hex in consumers or templates. Palettes may be
light, dark or monochrome; use the [key meanings](docs/features/palettes.md#palette-keys),
not the appearance of one scheme.

Edit [templates](templates/) at the output’s repo-relative path, never the
gitignored output. Lua consumers can use [load.lua](load.lua) directly.
`theme check` reports stale files without writing; `theme` renders.
`theme set NAME` also changes the active palette and reloads live apps.
