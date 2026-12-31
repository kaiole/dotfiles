<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/a8a58425-f930-4a42-8a3d-1212c323f971" />

## dotfiles

Personal config for Linux (Hyprland) and macOS. `scripts/install` symlinks config
files and directories into place; its [link table](scripts/install) gives exact destinations.
Use the [feature map](docs/features/README.md) to trace a behavior across
apps. [`./check`](docs/checks.md) runs offline without applying the config.

## What's configured

| Dir | Tool | Platform |
| --- | --- | --- |
| `hypr/` | [Hyprland](https://hyprland.org/) + hypridle + hyprlock | Linux |
| `waybar/` | [Waybar](https://github.com/Alexays/Waybar) | Linux |
| `rofi/` | [rofi](https://github.com/davatorium/rofi) (launcher, menus) | Linux |
| `dunst/` | [Dunst](https://dunst-project.org/) (notifications) | Linux |
| `helium/` | Unpacked browser theme | Linux |
| `hyprcast/` | Hyprcast overlay | Linux |
| `satty/` | [Satty](https://github.com/Satty-org/Satty) (screenshot annotation) | Linux |
| `fontconfig/`, `user-dirs.dirs` | fontconfig, xdg-user-dirs | Linux |
| `pacman/` | makepkg (AUR build flags) | Linux |
| `systemd/` | systemd user units (`media-clean` and `dev-sync` timers) | Linux |
| `aerospace/` | [AeroSpace](https://github.com/nikitabobko/AeroSpace) (tiling WM) | macOS |
| `mini/` | [mini](https://github.com/kaiole/mini) (app launcher) | macOS |
| `nvim/` | [Neovim](https://neovim.io/) | both |
| `tmux/` | [tmux](https://github.com/tmux/tmux) | both |
| `zsh/` | zsh (host + ROS container) | both |
| `ghostty/` | [Ghostty](https://ghostty.org/) | both |
| `yazi/` | [Yazi](https://github.com/sxyazi/yazi) | both |
| `sioyek/` | [Sioyek](https://sioyek.info/) (PDF reader) | both |
| `kat/` | kat PDF and EPUB reader settings | both |
| `git/` | Global Git config and ignores | both |
| `fastfetch/`, `btop/` | fastfetch, btop (theme only) | both |
| `ruff/` | ruff (fallback Python format settings) | both |
| `scripts/` | Standalone commands, incl. `tmux-sessionizer` and `theme` | both |
| `theme/` | Switchable palettes for every app's colors | both |
| `claude/`, `pi/` | Claude Code and pi agent config; pi also has global instructions | both |

## Required packages

**Linux:** `hyprland`, `hypridle`, `hyprlock`, `waybar`, `rofi`, `dunst`, `libnotify`,
`ghostty`, `cava` (waybar visualizer), `fastfetch`, `wireplumber` (`wpctl`),
`playerctl`, `hyprpicker`, `grim`, `slurp`, `wl-clipboard`, `satty`, `awww` (wallpapers),
`cargo` (builds `wall_select`), `libvips` (its rofi fallback), and a browser (autostart runs `helium-browser`).

**macOS:** `aerospace`, `ghostty`, `mini`.

**Both:** `zsh`, `tmux`, `neovim`, `yazi`, `sioyek`, `git`, `fzf`, `ripgrep`,
`fd`, `jq` (Claude status line), and a C compiler + `make` (nvim builds
telescope-fzf-native).

**Font:** CaskaydiaCove Nerd Font Mono, from [Nerd Fonts](https://www.nerdfonts.com/font-downloads).
Adwaita Mono covers glyphs it lacks, such as tmux's `⸸`: Arch's
`adwaita-fonts` (fontconfig picks it up), or on macOS
`brew install --cask font-adwaita` plus
`font-codepoint-map = U+2E38=Adwaita Mono` in `mac.ghostty` (a full
fallback would also restyle the prompt's `➜`/`✗`).

For private [ideas and development memory](scripts/dev-sync/README.md), set up
Python 3.9+ and a separate private Git checkout at `~/mem`.

For Pi, see [Pi prerequisites and checks](pi/docs/features/setup.md#verify), including
Poppler and qpdf for the PDF reader.

## Install

```bash
git clone --recurse-submodules https://github.com/kyleqbnguyen/dotfiles ~/dotfiles
~/dotfiles/scripts/install          # link configs and commands, render theme files
```

`install` makes every link for the current platform and never replaces a file
it didn't link: those are reported as conflicts. It also hooks git, so `git
pull` reruns it and a link or template added on one machine reaches the
other. `scripts/install --check` shows what it would do. See
[`scripts/README.md`](scripts/README.md).

## Theming

Colors come from the active palette in `theme/palettes/`. `theme` renders
`theme/templates/<path>` to `<path>`; the outputs are gitignored, so run it once
after cloning (`scripts/install` does).

```bash
theme               # rebuild with the current palette
theme check         # list generated files that are out of date
theme list          # * marks the active palette
theme set <name>    # switch, rebuild, reload running apps
```

After `theme set`:

- **Reload live:** tmux, Ghostty, Waybar, Hyprland, Dunst, running nvims.
- **Reload themselves:** pi, Claude Code and the Hyprcast overlay (they watch
  their files).
- **Next launch:** rofi, yazi, btop, fastfetch, satty, hyprlock, new shells.
- **By hand:** Helium (press **Reload** on the Palette theme in
  `chrome://extensions`).
- **Not themed:** Sioyek, mini.

One-time setup that `scripts/install` can't do:

- **btop:** set `color_theme = "palette"` in `btop.conf`.
- **Claude Code:** restart sessions that were running before the first
  install.
- **Helium:** `chrome://extensions` → Developer mode → **Load unpacked** →
  `~/dotfiles/helium/theme`.
- **mini:** Free up **⌘Space** in System Settings → Keyboard → Keyboard
  Shortcuts → Spotlight, then open mini once to register it at login.
- **Ghostty on macOS** reloads through AppleScript; allow Automation access, or
  press **Cmd+Shift+,**.

To change colors, add a palette or theme a new app, see
the [color map](theme/docs/features/README.md).

## Credits

- `scripts/tmux-sessionizer/` derived from
  [ThePrimeagen/tmux-sessionizer](https://github.com/ThePrimeagen/tmux-sessionizer).
- `scripts/wall_select/`: based on the wallpaper selector by
  [gh0stzk](https://github.com/gh0stzk), via
  [Abhra00/Matuprland](https://github.com/Abhra00/Matuprland). GPL-3.0.
- waybar & rofi: I forgot who and where I got the config from from i'm sorry </3
