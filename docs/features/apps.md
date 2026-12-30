# Apps and media

For paths under home see the [installer table](../../scripts/install).
For all color changes start with [theme rules](../../theme/AGENTS.md).

## Music and recordings

- Linux [Waybar modules and clicks](../../waybar/config.jsonc) · [layout](../../waybar/style.css)
  · [Cava visualizer](../../waybar/scripts/waybar_cava). For Spotify keep
  `waybar_media <player> <width>` in sync with `max-length`.
  [MPRIS listener and tests](../../scripts/waybar_media/src/main.rs): JSON
  on changes, `artist - title` in width minus three cells plus `...`. Short
  titles stay compact; longer ones scroll at full width only during playback.
  An empty line hides a closed player. Run `cargo test --locked --offline`
  in `scripts/waybar_media` with [build dependencies](../../scripts/README.md#dependencies).
- Linux OBS: [daily timer](../../systemd/media-clean.timer) →
  [service](../../systemd/media-clean.service) → [media-clean](../../scripts/media-clean/media-clean).
  **Deletes all top-level regular files** older than seven days in
  `~/media/obs`, not just videos. In `~/media` only, [save NAME](../../zsh/media-save.zsh)
  moves the newest MKV into `saved/` without overwriting or moving an open
  recording (`fuser`). Test retention with a disposable HOME, not live media.

## Windows, fonts and files

- macOS [AeroSpace tiling](../../aerospace/aerospace.toml) and [FL Studio notes](../../aerospace/fl.md);
  [mini](../../mini/config.toml) launches at login. If ⌘Space opens Spotlight,
  follow [one-time setup](../../README.md#theming). The [mini theme](../../mini/theme.toml)
  hides the scrollbar, independent of the shared palette.
- [Font fallback and install](../../README.md#required-packages) · Linux
  [fontconfig](../../fontconfig/fonts.conf), [user folders](../../user-dirs.dirs)
  and [AUR build flags](../../pacman/makepkg.conf).
- [Yazi file manager](../../yazi/yazi.toml) and [keys](../../yazi/keymap.toml);
  [Sioyek PDF settings](../../sioyek/prefs_user.config) and [keys](../../sioyek/keys_user.config);
  [pz picker and font settings](../../pz/config.toml) and [reading preset](../../scripts/tmux-sessionizer/presets/read).
- [Fastfetch](../../theme/templates/fastfetch/config.jsonc) is fully generated.
  [btop](../../theme/templates/btop/themes/palette.theme) gets only a theme.
  [One-time setup](../../README.md#theming) also covers Helium and Ghostty.

## Git and code style

[Git config](../../git/config) and [global ignore](../../git/ignore) live under
`~/.config/git`; avoid a second `~/.gitconfig` (Git reads both). Check origins
with `git config --show-origin --list` locally. Identity, tag signing,
zdiff3 conflicts, rerere, histogram diffs, nvimdiff (`LOCAL,MERGED,REMOTE`)
and the [Claude filter](agents.md#claude-settings-and-delegation) live here.
[Ruff](../../ruff/ruff.toml) supplies an 80-column fallback, not a project
override; see [editor formatting](../../nvim/docs/features/formatting.md).
