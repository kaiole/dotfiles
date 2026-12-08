# Nested shells re-run every prepend; keep only the first (frontmost) occurrence.
typeset -U path PATH

# User executables must also be available to non-interactive launchers.
export PATH="$HOME/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"
export PATH="$HOME/.pi/agent/bin:$PATH"

# Toolchains too: a git hook run over ssh (`ssh host 'git pull'`) starts
# scripts/install in a shell that reads only this file, and it needs cargo and
# nvim. Homebrew is macOS-only; login shells get the rest from `brew shellenv`.
[[ -d /opt/homebrew/bin ]] && export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"
export PATH="$HOME/.cargo/bin:$PATH"

# Arch's archlinux-java points this at the default JDK; macOS has no such path.
[[ -d /usr/lib/jvm/default ]] && export JAVA_HOME=/usr/lib/jvm/default

# Linux: use the systemd user ssh-agent (ssh-agent.socket). macOS gets it from launchd.
[[ $OSTYPE == linux* && -z $SSH_AUTH_SOCK && -n $XDG_RUNTIME_DIR ]] && export SSH_AUTH_SOCK="$XDG_RUNTIME_DIR/ssh-agent.socket"
