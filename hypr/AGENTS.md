# Hyprland 0.57+

Use the [desktop map](README.md) before edits, especially the
[blank, lock and suspend constraints](idle.md). Linked as `~/.config/hypr`.

[hyprland.lua](hyprland.lua) loads Lua modules using the `hl` API, **not**
old `bind =` or `windowrule =` syntax. See `/usr/share/hypr/stubs/hl.meta.lua`
(wired by [.luarc.json](.luarc.json)) and `/usr/share/hypr/hyprland.lua`.
Hypridle and hyprlock still use hyprlang. Follow [theme rules](../theme/AGENTS.md);
never edit generated `hyprlock-colors.conf`.

## Verify

Offline first (unknown rules/keys, misspelled API calls):

```sh
Hyprland --verify-config -c ~/dotfiles/hypr/hyprland.lua
lua-language-server --check ~/dotfiles/hypr --checklevel=Warning
```

Live: `hyprctl reload && hyprctl configerrors`. No checker for hypridle
(reads config only at startup) or hyprlock (test via `loginctl lock-session`).
