# Terminal, sessions and panes

[Ghostty](../ghostty/config.ghostty) loads optional untracked
`arch.ghostty` / `mac.ghostty` overrides. Its login shell clears inherited
tmux variables to start a new client: attach if possible, else sessionize
home, or use Zsh without tmux. Check with `ghostty +validate-config`.

[tmux.conf](tmux.conf) owns keys and hooks. Prefix **Ctrl-Space**; `r`
reloads live (`tmux source-file ~/dotfiles/tmux/tmux.conf`), `o` switches
back, `D` detaches into a login shell. [Copy/paste across SSH](../docs/features/clipboard.md).

## Switch or create a project

**Ctrl-F** comes from [Zsh](../zsh/.zshrc), [Neovim](../nvim/lua/config/sessionizer.lua)
or [Pi](../pi/picosystem/tmux-sessionizer/index.ts). tmux's root binding
intercepts it for Claude Code and dispatches specially for
[ROS panes](../scripts/tmux-sessionizer/ROS.md); **prefix Ctrl-F** always
opens the host picker. Only sessions with `@ros_container` route ordinary
window/split binds through [ros-tmux](../scripts/tmux-sessionizer/ros-tmux).

- [Picker](../scripts/tmux-sessionizer/tmux-sessionizer) (Bash 3.2+, fzf)
  switches by session ID or matches canonical directory to session path.
  `parent-search:relative/name` creates under the highlighted directory;
  creation mode keeps parents hidden by existing sessions, rejects traversal
  and symlink escapes. Popup dimensions shrink for phones.
- [Pi threads](../pi/picosystem/threads/README.md) share the reserved
  `_pi_threads` session on this server. The picker ignores it, even when its
  path matches the project. Use `/threads pick`, `/threads open ID` or
  **prefix y** for a waiting agent, then **prefix o** to switch back.
- [Discovery and preset rules](../scripts/tmux-sessionizer/tmux-sessionizer.conf)
  are trusted Bash in `~/.config/tmux-sessionizer`. Roots only unless `:1`
  includes children. Deepest matching preset root wins. Presets run only
  for **new** sessions; a failure preserves the session for inspection.
- [dev](../scripts/tmux-sessionizer/presets/dev) (e.g. `~/personal/rec`,
  `~/mem`) opens shell, vim and agent with vim focused. The default is
  [zsh](../scripts/tmux-sessionizer/presets/zsh); books and papers use
  [read](../scripts/tmux-sessionizer/presets/read), media folders
  [yazi](../scripts/tmux-sessionizer/presets/yazi). The `read` preset opens
  the first top-level PDF in a `kat` window and focuses vim. It uses
  `~/personal/vibes/kat/reader/build/release/desktop/kat` on Linux and
  `build/mac/desktop/kat` in the same checkout on macOS.
  [agent](../scripts/tmux-sessionizer/presets/agent) (vibes, dotfiles, prod,
  cfc) gives one shell named agent, not an automatic model call.

Check [discovery](../scripts/tmux-sessionizer/tests/test-discovery.bash),
[creation and reuse](../scripts/tmux-sessionizer/tests/test-sessionizer.bash)
and [ROS dispatch / startup](../scripts/tmux-sessionizer/ROS.md#validation)
with Bash. The real container tests are opt-in.

## Floating notes and shortcuts

- Prefix `N` toggles [mem.sh](mem.sh); `v` swaps Neovim on `~/vault/mem.md`
  with a plain shell for an agent in `~/vault`. One **real pane** floats at
  a time to preserve bracketed paste. Hidden panes return to **reserved
  `_mem`**; quitting Neovim kills that session including its shell. This
  isn't the [private notes checkout](../scripts/dev-sync/README.md) (`mem`).
- Prefix `b` toggles the unfocused [shell key reference](shortcuts.sh)
  per window, even over zoom. Check both floats after resizing:
  `window-resized` hooks pin shortcuts top-right and center notes at 80%.

## Agents and status

- [Agent keys](agents.conf) → [tree and next waiting](../scripts/notifi/docs/features/tmux.md).
  The [colors template](../theme/templates/tmux/colors.conf) renders
  `@notifi` per pane. The right side of the status bar counts running,
  pending and seen agents across this server from those same pane marks.
  For Pi prompt splits see [Ctrl-G](../pi/picosystem/split-editor/README.md).
- Prefix `a` → [manual sleep lock and indicator](../scripts/README.md#check-awake).
  `⸸` frames the session while prefix is down. The right-hand tibi timer
  yields to the window list and agent counts: tmux can't measure command output so `TIBI_W`
  reserves 32 cells. Resize to check the cutoff against the [Waybar timer](../waybar/config.jsonc).
