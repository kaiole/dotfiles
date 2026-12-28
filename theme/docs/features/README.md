# Colors and reloads

[Editing rules](../../AGENTS.md) apply to every app below.

- [Import a scheme, choose a role or add a key](palettes.md) — shared ANSI, syntax and UI colors.
- [Theme an app](apps.md) — include vs whole-file templates, placeholder formats, validation, Helium and Claude exceptions.
- [Neovim highlights](nvim.md) — transparency, plugin defaults and hot reload.
- [Switch palettes and check which apps reload](../../../README.md#theming) — commands, manual setup and next-launch exceptions.

## Where a switch can fail

1. [load.lua](../../load.lua) resolves the gitignored `theme/current`, falling
   back to `lackluster-red`. [Hyprland](../../../hypr/config/appearance.lua)
   and Neovim read the palette directly.
2. [build.lua](../../build.lua) checks **all** palettes against the default,
   then renders **all** templates in memory. Bad keys, formats or colors fail
   before writes. Only changed outputs are rewritten to avoid waking watchers.
3. [theme set](../../../scripts/theme/theme) builds the requested palette
   **before** recording it and calling `reload()`. Reloads are best effort;
   a busy Neovim needn't stall the others. For a stale file run `theme check`
   (exit 1 on drift); for a stale UI check the app's reload path.
