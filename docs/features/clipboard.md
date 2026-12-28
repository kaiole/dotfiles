# Copy here, paste there

**Terminal writes follow the attached device**, not where the pane started.
A desktop pane may later be attached over SSH from Termius on a phone.

- [tmux](../../tmux/tmux.conf) forwards vi copy-mode selections (`v`, `y`)
  and application OSC 52. `set-clipboard on`, not `external`, lets **any**
  pane program set the clipboard. [Zsh](../../zsh/.zshenv) exports
  `PI_CLIPBOARD_OSC52=1` even without SSH. [Ghostty](../../ghostty/config.ghostty)
  suppresses duplicate copy toasts (Claude passthrough plus tmux forwarding).
- [Neovim in tmux](../../nvim/lua/config/clipboard.lua) writes `"+` and
  `"*` to both `tmux load-buffer -w` and the native host clipboard when
  available. Wait up to two seconds **per write** for immediate paste/quit;
  a failed write shouldn't suppress the other. Outside tmux leave provider
  choice to Neovim.
- **Reads are host-side.** Neovim selects `pbpaste` or `wl-paste`, otherwise
  the newest tmux buffer (not a retry after a failed native read). Never
  request OSC 52 reads: Ghostty prompts and Termius doesn't answer. To
  paste **from the phone**, use Termius Paste.

## SSH broke local paste

tmux excludes display variables from `update-environment` so SSH can't
strip them. [desktop-env.sh](../../tmux/desktop-env.sh) imports the systemd
user environment before the first pane (attach alone is too late) and on
`client-attached`; clear old session removal markers, not explicit overrides.
Compare `tmux show-environment -g` with the session and a **new** pane.
[Orphan cleanup](../../scripts/tmux-orphans/tmux-orphans) deliberately
spares `wl-copy`: it must stay alive to serve pastes.

From `nvim/`, run `nvim --headless -u NONE -l tests/clipboard.lua`
([stub tools](../../nvim/tests/clipboard.lua)). For end-to-end verification,
reattach the same pane on each device; test copy mode, Pi and a Neovim yank
separately, then compare host register paste with terminal paste.
