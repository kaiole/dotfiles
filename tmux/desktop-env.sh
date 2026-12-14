#!/bin/sh
# tmux.conf runs this before the first pane and on later attaches. The SSH
# client has no display, but the desktop exports its own to the user manager.
command -v systemctl >/dev/null || exit 0
keys='DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_CURRENT_DESKTOP|XDG_SESSION_DESKTOP|XDG_SESSION_TYPE'
desktop=$(systemctl --user show-environment 2>/dev/null | grep -E "^($keys)=") || exit 0
printf '%s\n' "$desktop" | while IFS='=' read -r key value; do
    tmux set-environment -g "$key" "$value"
done

# An old SSH attach may have marked a variable for removal (-NAME). That
# masks the global value. Leave explicit per-session assignments alone.
for session in $(tmux list-sessions -F '#{session_id}'); do
    tmux show-environment -t "$session" | grep -E "^-($keys)$" | while read -r removed; do
        tmux set-environment -u -t "$session" "${removed#-}"
    done
done
