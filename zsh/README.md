# Zsh

Two entry points share one preferences file.

| File | Used by | Owns |
| --- | --- | --- |
| `.zshenv` | host, every zsh including non-interactive ones (`~/.zshenv`) | PATH that scripts and git hooks need: user bins, Cargo, Homebrew, Rokit (when installed); SSH agent discovery; `PI_CLIPBOARD_OSC52=1` so Pi's copies reach the terminal attached to tmux |
| `.zshrc` | host (`~/.zshrc`) | Cargo PATH, opam environment (default switch), secrets, `~/.zshrc.local` (→ `.zshrc.local.linux` or `.macbook`, both source `.zshrc.local.shared`), host aliases, Ctrl-F sessionizer |
| `ros.zsh` | ROS container (its `.zshrc` sources `/run/host/home/red/dotfiles/zsh/ros.zsh`) | Ubuntu PATH, clearing inherited Python variables, ROS setup, its own history and cache paths |
| `media-save.zsh` | host, Linux (`.zshrc.local.linux`) | `save NAME`, defined only while the cwd is `~/media`: moves the newest `obs/*.mkv` to `saved/NAME.mkv` |
| `mem.zsh` | host, Linux and macOS (`.zshrc`) | `keep`, `start`, `scrap`, `retire` and `restore` shortcuts in `~/mem`; global completion for the installed `idea` and `mem` commands (`completions/_mem_cli`) |
| `shared/init.zsh` | both | Oh My Zsh git plugin, editor, aliases, colors, prompt |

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

In tmux, press **Ctrl-Space, then b** to open the shell-editing shortcut popup.
Close it with **q**, **Esc**, or **Ctrl-C**. It is a read-only reference, not a
keybinding setup; its contents live in [`tmux/shortcuts.sh`](../tmux/shortcuts.sh).

## Memory commands

`idea` and `mem` are installed by `scripts/install` and work from any directory.
Both accept `new SLUG` and `list [--all|--json]`. In `~/mem` and its subfolders,
these shortcuts forward `NAME` and any other arguments unchanged:

| Shortcut | Installed command |
| --- | --- |
| `keep NAME` | `idea keep NAME` |
| `start NAME` | `idea start NAME` |
| `scrap NAME` | `idea scrap NAME` |
| `retire NAME` | `mem retire NAME` |
| `restore NAME` | `mem restore NAME` (ideas and efforts) |

`idea restore NAME` is also available directly. The installed commands handle
name resolution, state changes and trash confirmation; the shell
shortcuts do not move or delete files themselves. They never shadow an existing
command. Tab completion asks the installed command for eligible names, including
qualified names when needed. If there are no eligible names, it doesn't suggest
files from the current directory. ROS does not load this integration.

## ROS panes in tmux

`../scripts/tmux-sessionizer/ros-zsh/.zshrc` sources the container's `.zshrc`,
then adds per-pane directory and prompt reporting. Ctrl-F there is handled by
host tmux. See [the ROS workflow](../scripts/tmux-sessionizer/ROS.md).

## Reload

Open a new shell, or `source ~/.zshrc`. When upgrading from the old `cfc`
alias or `~/vault/ideas` shortcuts, open a new shell once to clear their old
in-memory definitions. The `~/cfc` directory is left alone.

## Checks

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
