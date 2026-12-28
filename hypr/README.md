# Linux desktop

[Lua API and verification](AGENTS.md) · [Blank, lock, wake and suspend](idle.md)
· [Status bar and media](../docs/features/apps.md#music-and-recordings)

## Windows and keys

- [Super bindings](config/keybindings.lua) include media keys, Super+Z to hide
  Waybar and Super+R for `fastedit` (resize, Shift swaps, `=` [balances every
  dwindle split](config/balance.lua)). [Input](config/input.lua) owns device
  settings; switching Colemak-DH/QWERTY keeps bindings on Colemak positions.
- [Window rules](config/window-rules.lua) place apps and override opacity.
  **Workspace 5 is numbered** so Waybar tracks the swap space. Change the
  Obsidian rule, Super+Shift+O and [Super+O toggle](scripts/toggle_swap_space)
  together. `hyprctl dispatch` takes Lua, e.g.
  `hyprctl dispatch 'hl.dsp.focus({ workspace = "1" })'`.
- [Outputs](config/monitors.lua) · [gaps, layout and palette](config/appearance.lua)
  · [session startup](config/autostart.lua). Hyprcast plugin and Super+D/V
  overlay commands both point to a local release build in
  `~/personal/vibes/hyprcast`; replace both when installed. [Overlay colors](../theme/templates/hyprcast/overlay.toml).

## Launchers, images and notifications

- Super+Space → [toggle](scripts/toggle_rofi) → [rofi](../rofi/config.rasi)
  → [layout](../rofi/themes/theme.rasi), [fonts](../rofi/share/fonts.rasi)
  and [colors](../theme/templates/rofi/share/colors.rasi).
- Super+W → [wallpaper picker](../scripts/wall_select/src/main.rs) (toggle),
  [layer shell and input](../scripts/wall_select/src/ui.rs),
  [old rofi layout](../scripts/wall_select/src/draw.rs). [Build and tracing](../scripts/README.md#dependencies).
- Super+C/S → [region/full screenshot](scripts/screenshot); copy, or add
  Shift to save under `~/images/screenshots`. The [dunst](../dunst/dunstrc)
  Edit action (click or Super+Y) opens [Satty](../satty/config.toml) in a
  centered float. Check cancellation, Ctrl+C copy and Ctrl+S save separately.
- Super+Y without a notification, Super+Shift+Y and Super+N:
  [focus agents or close notifications](../scripts/notifi/docs/features/hyprland.md). Edit the
  [dunst palette drop-in](../theme/templates/dunst/dunstrc.d/99-palette.conf)
  for colors, not notification routing.
