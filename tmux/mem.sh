#!/bin/sh
# prefix N and prefix v in tmux.conf. The _mem session holds nvim on
# ~/vault/mem.md (window vim) and a shell in ~/vault for an agent (window
# agent); @mem_vim and @mem_agent name their panes. Shown, one of them floats
# in the window it was called from, as a real pane rather than a popup's
# nested tmux client, which would see a paste as typed keys (each newline
# arrived in nvim as C-j, \e[106;5u). Hidden, it goes back to _mem.
#
#   mem.sh toggle <pane>  show nvim in <pane>'s window, or hide what is shown
#   mem.sh swap <pane>    swap the shown pane between nvim and the shell, or
#                         show the shell
#
# Quitting nvim kills the session, the shell included.
mode=$1 here=$2
case $mode in toggle|swap) ;; *) echo "usage: mem.sh toggle|swap <pane>" >&2; exit 2 ;; esac
[ -n "$here" ] || { echo "mem.sh: no pane given" >&2; exit 2; }

# display -t falls back to the current pane when its target is gone, so a
# live pane is one that answers with its own id.
alive() { [ -n "$1" ] && [ "$(tmux display -p -t "$1" '#{pane_id}' 2>/dev/null)" = "$1" ]; }
get() { tmux display -p -t "$1" "$2"; }

cd "$HOME/vault" || exit 1
vim=$(tmux show -sv @mem_vim 2>/dev/null)
agent=$(tmux show -sv @mem_agent 2>/dev/null)
if ! alive "$vim"; then
  tmux kill-session -t =_mem 2>/dev/null
  vim=$(tmux new-session -d -P -F '#{pane_id}' -s _mem -n vim \
    'nvim mem.md; tmux kill-session -t "=_mem"')
  tmux set -s @mem_vim "$vim"
fi
if ! alive "$agent"; then
  agent=$(tmux new-window -d -P -F '#{pane_id}' -t _mem: -n agent)
  tmux set -s @mem_agent "$agent"
fi

name() { [ "$1" = "$vim" ] && echo vim || echo agent; }
hide() { tmux break-pane -d -s "$1" -t _mem: -n "$(name "$1")"; }

shown=
for p in "$vim" "$agent"; do
  [ "$(get "$p" '#{session_name}')" != _mem ] && shown=$p
done
win=$(get "$here" '#{window_id}')

if [ -n "$shown" ] && [ "$(get "$shown" '#{window_id}')" = "$win" ]; then
  case $mode in
    toggle) hide "$shown" ;;
    swap)
      other=$vim; [ "$shown" = "$vim" ] && other=$agent
      tmux swap-pane -s "$other" -t "$shown" \; select-pane -t "$other"
      tmux rename-window -t "$(get "$shown" '#{window_id}')" "$(name "$shown")"
      ;;
  esac
  exit
fi

# Shown elsewhere: bring that one here; otherwise nvim, or the shell for swap.
[ -n "$shown" ] && hide "$shown"
show=$vim
[ -n "$shown" ] && show=$shown
[ -z "$shown" ] && [ "$mode" = swap ] && show=$agent

# A placeholder floating pane takes the place, then swaps with the one
# shown and dies in _mem; join-pane would take its room from the tiled panes.
# The window is unzoomed first, or the pane would be hidden under the zoom.
[ "$(get "$here" '#{window_zoomed_flag}')" = 1 ] && tmux resize-pane -Z -t "$here"
slot=$(tmux new-pane -d -P -F '#{pane_id}' -t "$here" \
  -x 80% -y 80% -X 10% -Y 10% 'sleep 60')
tmux swap-pane -d -s "$show" -t "$slot" \; \
  select-pane -t "$show" \; \
  kill-pane -t "$slot" || { tmux kill-pane -t "$slot"; exit 1; }
