# Nested shells re-run every prepend; keep only the first (frontmost) occurrence.
typeset -U path PATH

# User executables must also be available to non-interactive launchers.
export PATH="$HOME/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"
export PATH="$HOME/.pi/agent/bin:$PATH"

# Pi copies with OSC 52 too even where it sees no SSH (a pane made at the
# desk, attached later from the phone); tmux sends it on to the attached
# terminal (set-clipboard on in tmux/tmux.conf).
export PI_CLIPBOARD_OSC52=1

# Toolchains too: a git hook run over ssh (`ssh host 'git pull'`) starts
# scripts/install in a shell that reads only this file, and it needs cargo and
# nvim. Homebrew is macOS-only; login shells get the rest from `brew shellenv`.
[[ -d /opt/homebrew/bin ]] && export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"
export PATH="$HOME/.cargo/bin:$PATH"
[[ -d $HOME/.rokit/bin ]] && export PATH="$HOME/.rokit/bin:$PATH"

# Arch's archlinux-java points this at the default JDK; macOS has no such path.
[[ -d /usr/lib/jvm/default ]] && export JAVA_HOME=/usr/lib/jvm/default

# Linux: use the systemd user ssh-agent (ssh-agent.socket).
[[ $OSTYPE == linux* && -z $SSH_AUTH_SOCK && -n $XDG_RUNTIME_DIR ]] && export SSH_AUTH_SOCK="$XDG_RUNTIME_DIR/ssh-agent.socket"

# macOS SSH sessions don't inherit the desktop's agent or get Keychain prompts.
# Use our own login session's socket only when no agent was forwarded.
if [[ $OSTYPE == darwin* && -n $SSH_CONNECTION && -z $SSH_AUTH_SOCK ]]; then
  () {
    local sock
    sock=$(/bin/launchctl print "gui/$UID/com.openssh.ssh-agent" 2>/dev/null |
      /usr/bin/awk '$1 == "SSH_AUTH_SOCK" && $2 == "=>" { print $3 }')
    if [[ -S $sock && -O $sock ]]; then
      export SSH_AUTH_SOCK=$sock
    fi
  }
fi
