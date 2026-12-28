# Screen blanking, focus and sleep

[hypridle.conf](hypridle.conf) sets timers and calls [idle.lua](config/idle.lua)
in the compositor via `hyprctl eval`. [Verification and reload](AGENTS.md#verify).

- **Blank (10 min):** arm the separate input-only wake listener first.
  The Samsung can disconnect on DPMS off, resetting the Wayland timer
  without input. Keep that timer for blanking so playback still inhibits it.
  Retry power-off only once per cycle to avoid a hotplug loop. Repair focus
  even on later reconnects; ordinary wake shouldn't steal a click, whereas
  unlock may need to undo refocusing under the pointer.
- **Lock (15 min, Super+minus or before sleep):** call `loginctl lock-session`.
  Only hypridle's `lock_cmd` starts [hyprlock](hyprlock.conf), behind a
  `pidof` guard via [lock](scripts/lock) which links the current wallpaper.
- **Suspend (30 min):** `condition_cmd` (hypridle 0.1.8+) retries every
  minute while a blocking logind idle or sleep inhibitor remains. Otherwise
  the timeout fires once, suspend is refused and it's never retried. Only
  input cancels the wait; lid open alone can lead to another suspend.
  Check logind here, not on all listeners: the display should still blank
  and lock. Wayland and screensaver inhibits still apply to all three.

## Which lock?

[Pi woke](../pi/picosystem/woke/README.md) holds an idle lock during work;
[Claude hooks](../claude/settings.json) use a per-session
[sleep lock](../claude/keep-awake.sh) from prompt to Stop or exit.
A Stop hook continuation (`/goal`) can run without it, so recent transcripts
under `~/.claude/projects` also delay suspend for ten minutes.
[Manual awake](../scripts/README.md#check-awake) is independent of both.
Check `systemd-inhibit --list` as well as transcript activity before changing
timers; the tmux indicator isn't a list of all inhibitors.
