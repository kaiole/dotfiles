# Zsh

## Where a setting takes effect

- [Every host shell](.zshenv), including Git hooks over SSH: PATH for
  user bins, Cargo, Homebrew and Rokit, [SSH agent](#git-over-ssh-on-macos),
  [Pi clipboard forwarding](../docs/features/clipboard.md). Keep
  noninteractive dependencies out of the interactive startup file.
- [Interactive host](.zshrc): Cargo, default opam switch, secrets, aliases
  (`qpi`, `pro`), completions, [Ctrl-F](../tmux/README.md#switch-or-create-a-project).
  `~/.zshrc.local` selects [Linux](.zshrc.local.linux) or [Mac](.zshrc.local.macbook);
  both source [shared host overrides](.zshrc.local.shared). Linux also loads
  [save for OBS recordings](../docs/features/apps.md#music-and-recordings).
- [ROS container](ros.zsh): Ubuntu PATH, clear inherited Python variables,
  ROS setup, separate history/cache. Its own `.zshrc` sources
  `/run/host/home/red/dotfiles/zsh/ros.zsh`.
- [Both](shared/init.zsh): Oh My Zsh git plugin, editor, history dedup,
  aliases, prompt and [generated colors](../theme/templates/zsh/themes/).

## Rules

- `shared/init.zsh` is sourced by both, so keep it portable: no PATHs,
  credentials or ROS setup. It finds theme files relative to itself, because
  `$HOME` differs in the container.
- Each environment has its own Oh My Zsh at `$HOME/.oh-my-zsh`. Auto-update is
  off in the container; run `omz update` there by hand.
- Caches always use explicit paths (`~/.cache/zsh`, `~/.cache/oh-my-zsh`), never
  `$ZDOTDIR`: for ROS panes `$ZDOTDIR` is this repo.

## Git over SSH on macOS

Remote commands don't inherit the Mac desktop's SSH agent, and Keychain
can't prompt in that session. When `SSH_AUTH_SOCK` is unset, `.zshenv`
asks launchd for the signed-in user's agent socket. This uses the Mac's
own loaded keys without enabling agent forwarding. After a reboot, sign
in on the Mac and load the key there if needed (`ssh-add ~/.ssh/id_ed25519`).

Check from Linux: `ssh blue 'git -C ~/dotfiles ls-remote origin HEAD'`.

## Shell shortcut reference

[Ctrl-Space b](../tmux/README.md#floating-notes-and-shortcuts) toggles
a read-only reference, not bindings. Unlike a popup, the [current pane](../tmux/shortcuts.sh)
doesn't implement popup key handling. Use the same binding to close it.

## Memory commands

[idea and mem](../scripts/dev-sync/README.md#everyday-use) work everywhere
on the host. [mem.zsh](mem.zsh) adds `keep`, `start`, `scrap`, `retire`
and `restore` in `~/mem` and below, forwarding arguments unchanged.
[Completion](completions/_mem_cli) is global for the installed commands.

`idea restore NAME` is also available directly. The installed commands handle
name resolution, state changes and trash confirmation; the shell
shortcuts do not move or delete files themselves. They never shadow an existing
command. Tab completion asks the installed command for eligible names, including
qualified names when needed. If there are no eligible names, it doesn't suggest
files from the current directory. ROS does not load this integration.

## ROS panes in tmux

[Pane startup](../scripts/tmux-sessionizer/ros-zsh/.zshrc) sources the container's `.zshrc`,
then adds per-pane directory and prompt reporting. Ctrl-F there is handled by
host tmux. See [the ROS workflow](../scripts/tmux-sessionizer/ROS.md).

## Reload

Open a new shell, or `source ~/.zshrc`. When upgrading from the old `cfc`
alias or `~/vault/ideas` shortcuts, open a new shell once to clear their old
in-memory definitions. The `~/cfc` directory is left alone.

## Checks

[Memory tests](tests/memory.zsh) use a temporary home. The interactive
shell and container checks below require local setup.

```sh
for file in zsh/.zshenv zsh/.zshrc zsh/ros.zsh zsh/shared/init.zsh zsh/mem.zsh zsh/completions/_mem_cli; do
  zsh -n "$file" || break
done
env -u FPATH zsh -f zsh/tests/memory.zsh
zsh -ic 'alias gst; command -v python3'
distrobox enter ubuntu-ros --no-tty -- zsh -ic \
  'alias gst; command -v python3; print -r -- "$ROS_DISTRO"; print -r -- "$HISTFILE"'
bash scripts/tmux-sessionizer/tests/test-ros-integration.bash
```

The last check uses the existing container with a throwaway workspace and tmux
server. It doesn't run robot nodes.
