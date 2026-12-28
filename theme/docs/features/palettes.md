# Palettes

[Each palette](../../palettes/) must define exactly the keys of
[lackluster-red.lua](../../palettes/lackluster-red.lua) as flat
`key = "#rrggbb"` entries. [The build](../../build.lua) validates every
palette, not just the selected one.

## Palette keys

The neutrals are a ramp from the background toward the foreground. That works the
same for light palettes: there, `bg` is the lightest color and `fg_max` the darkest.

| Key | Role |
|---|---|
| `bg` | Base background (terminal, windows) |
| `bg_alt` | Slightly off the base: darkest panels; text on colored chips/badges |
| `surface` | Raised surfaces: bars, status lines, selected-row background |
| `border` | Borders, separators, inactive outlines |
| `fg_faint` | Faintest text: comments, hints, placeholders |
| `fg_dim` | Dim text: labels, inactive tabs |
| `fg_muted` | Secondary text |
| `fg` | Main text |
| `fg_strong` | Emphasized text, active borders |
| `fg_bright` | Stronger emphasis |
| `fg_max` | Strongest foreground: titles, active item, cursor |
| `accent` | Primary highlight: search matches, pointers, mode indicators |
| `accent_muted` | Subdued highlight: search items, links, special tokens |
| `accent_alt` | Tertiary highlight |
| `error` | Errors, deletions, cut, dangerous actions |
| `success` | Success, additions, executables |
| `warning` | Warnings, modified |
| `panel`, `popup`, `statusbar` | Extra background shades for apps with layered UIs (pi, Telescope) |
| `error_bg` | Background tint behind error blocks |
| `whitespace` | Visible whitespace characters |
| `syntax_*` | Code highlighting, shared by nvim and pi. One key per token kind: `comment`, `keyword`, `return`, `exception`, `function` (definitions), `call`, `param`, `variable`, `member`, `constant`, `constant_builtin`, `string`, `escape`, `type`, `type_def`, `type_builtin`, `builtin`, `special`, `tag`, `punctuation` (see the palette file's comments) |
| `ansi0`–`ansi15` | Terminal 16 colors (0–7 normal: black, red, green, yellow, blue, magenta, cyan, white; 8–15 bright) |

A palette may give several keys the same value. `lackluster-red` sets `accent` and `error` to the same red and `accent_muted` to a gray, for example.

## Applying a palette the user found

1. Get the scheme's colors from the user, or from its official source: a ghostty/kitty/alacritty theme, a base16 YAML, or a nvim colorscheme's palette file.
2. Copy `palettes/lackluster-red.lua` to `palettes/<name>.lua` and fill in **every** key by role:
   - **Neutrals:** sort the scheme's background, surface, border and foreground shades from the background outward into `bg` … `fg_max`. If the scheme has fewer shades than the ramp, interpolate between neighbors or repeat values.
   - **Accents:** the scheme's main highlight goes to `accent`; its red to `error`; its green to `success`; its yellow/orange to `warning`. Use other hues for `accent_muted` and `accent_alt`.
   - **Extras:** derive `panel`, `popup`, `statusbar`, `error_bg` and `whitespace` from shades near `bg`.
   - **Syntax:** take the `syntax_*` colors from the scheme's own nvim colorscheme where possible (its string, keyword, function, type, … colors). A monochrome palette can set them all to neutrals.
   - **Terminal colors:** use the scheme's 16 terminal colors for `ansi0`–`ansi15`.
3. Run `theme set <name>`, and report [which apps reloaded live and which pick it up on next launch](../../../README.md#theming).

## Adding a key

Only add a key when an app has a role that no existing key covers. Add it, with a role comment, to **every** file in `theme/palettes/` and to the table above; the build flags any palette you miss.

Check [app-specific constraints](apps.md#gotchas) before switching, especially
Helium’s new-tab tiles and Claude’s ANSI base. Use `theme check` for a dry run.
