# AGENTS.md — hypr

Hyprland (0.57+), hypridle and hyprlock. Linked as `~/.config/hypr`, so edits
are live after a reload.

## The config is Lua, not hyprlang

`hyprland.lua` is the entry point; it `require`s `config/*.lua`. There is no
`hyprland.conf`. Everything goes through the `hl` global (`hl.config`,
`hl.bind`, `hl.dsp.*`, `hl.window_rule`, `hl.device`, `hl.on`). Don't write
`bind = ...`/`windowrule = ...` syntax from older docs.

- API reference: `/usr/share/hypr/stubs/hl.meta.lua` (LuaLS stubs, wired up by
  `.luarc.json`). Upstream example: `/usr/share/hypr/hyprland.lua`.
- `hyprctl dispatch` takes a Lua expression:
  `hyprctl dispatch 'hl.dsp.focus({ workspace = "1" })'`. Used by
  `scripts/toggle_swap_space`. Hypridle calls `config/idle.lua` via `hyprctl eval`.
- `hypridle.conf` and `hyprlock.conf` are still hyprlang.

## Files

| File | Holds |
| --- | --- |
| `config/monitors.lua` | Outputs |
| `config/idle.lua` | Hypridle's `hyprctl eval` callbacks: DPMS, one retry on output reconnect, focus restoration on reconnect, wake and unlock |
| `config/appearance.lua` | Gaps, borders, decoration, layout; colors from `theme/load.lua` |
| `config/autostart.lua` | `hyprland.start` hook: daemons, apps, Hyprcast plugin (dev build) |
| `config/input.lua` | Keyboard, pointer, per-device settings |
| `config/keybindings.lua` | All binds, the `fastedit` submap, media keys |
| `config/balance.lua` | Evens out every dwindle split on a workspace (`=` in `fastedit`) |
| `config/window-rules.lua` | App → workspace assignments, per-app rules |
| `scripts/` | Bind targets, called by absolute `~/.config/hypr/scripts/...` path |
| `hypridle.conf` | Lock, DPMS off, suspend timeouts |
| `hyprlock.conf` | Lock screen; sources generated `hyprlock-colors.conf` |

## Invariants

- **Locking:** `hypridle.conf`'s `lock_cmd` (via `scripts/lock`, which links
  the current wallpaper for the background) is the only thing that starts
  hyprlock, behind a `pidof` guard. Binds, timeouts and sleep call
  `loginctl lock-session`; running `hyprlock` directly skips the guard.
- **Display wake** uses a separate input-only listener armed before blanking.
  Don't put wake on the blanking listener: the Samsung can disconnect on
  DPMS off, resetting the normal Wayland timer without input. Keep that
  timer for blanking so playback still inhibits it.
- **Idle suspend** waits out blocking logind idle and sleep inhibitors
  (`condition_cmd` in `hypridle.conf`, needs hypridle 0.1.8+). Pi's `woke`
  takes an idle lock. Check it here instead of pausing all listeners, so the
  display still blanks and locks. Wayland and screensaver inhibits still
  apply to blank, lock and suspend. `../claude/keep-awake.sh` holds a sleep lock
  while Claude Code works, and `awake` (`../scripts/awake/`) until toggled
  off; without the wait the suspend is refused once and
  never retried. The same check holds off while any transcript under
  `~/.claude/projects` is under 10 minutes old, because a turn continued by a
  Stop hook (`/goal`) runs without the lock.
- **Workspace 5 is the swap space**, numbered (not named) so waybar tracks it.
  It is hard-coded in `scripts/toggle_swap_space`, the Super+Shift+O bind and
  the Obsidian rule; change all three together.
- **Colors** come from the theme (`../theme/AGENTS.md`). Never hard-code one,
  and never edit `hyprlock-colors.conf`; it is generated.
- **Hyprcast** paths point at a dev build in `~/personal/vibes/hyprcast`
  (`autostart.lua`, Super+D/V); replace them when it's installed.

## Verify

Check offline first; this doesn't touch the running session:

```sh
Hyprland --verify-config -c ~/dotfiles/hypr/hyprland.lua   # exit 1 on unknown keys/rules
lua-language-server --check ~/dotfiles/hypr --checklevel=Warning   # misspelled hl.* calls
```

Then apply: `hyprctl reload && hyprctl configerrors`. hypridle and hyprlock
have no checker: hypridle reads its config only at startup, and hyprlock is
tested by locking (`loginctl lock-session`).
