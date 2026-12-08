# Expose `keep`, `start` and `scrap` only in ~/vault/ideas and its folders.
# An idea's folder is its status: active/, archive/ or started/.
typeset -g _ideas_root="$HOME/vault/ideas"
typeset -ga _ideas_installed

# _ideas_find CMD ARGS...: set REPLY to the path of the one idea named by ARGS.
_ideas_find() {
  emulate -L zsh
  local cmd=$1
  shift
  if (( $# != 1 )) || [[ -z $1 || $1 == */* || $1 == .* ]]; then
    print -u2 -- "usage: $cmd NAME (an idea's name, not a path)"
    return 1
  fi
  local name=${1%.md}.md folder idea
  local -a found
  for folder in active archive started; do
    [[ -f $_ideas_root/$folder/$name ]] && found+=("$_ideas_root/$folder/$name")
  done
  if (( ! $#found )); then
    print -u2 -- "$cmd: no idea named ${name%.md}"
    return 1
  fi
  if (( $#found > 1 )); then
    print -u2 -- "$cmd: ${name%.md} is in more than one folder:"
    for idea in $found; do
      print -u2 -r -- "  ${idea/#$HOME/~}"
    done
    return 1
  fi
  REPLY=$found[1]
}

# _ideas_move CMD SRC FOLDER: move SRC into FOLDER without overwriting.
_ideas_move() {
  emulate -L zsh
  local cmd=$1 src=$2 dest="$_ideas_root/$3/${2:t}"
  command mkdir -p -- "${dest:h}" || return
  command mv -n -- "$src" "$dest" || return
  if [[ -e $src ]]; then
    print -u2 -- "$cmd: not moved, destination exists: ${dest/#$HOME/~}"
    return 1
  fi
  REPLY=$dest
}

# keep NAME: move the idea to active/ and restart its 30-day clock.
_ideas_keep() {
  emulate -L zsh
  _ideas_find keep "$@" || return
  if [[ ${REPLY:h:t} != active ]]; then
    _ideas_move keep "$REPLY" active || return
  fi
  # mv keeps the old modification time, which idea-archive goes by.
  command touch -- "$REPLY" || return
  print -r -- "Kept: ${REPLY/#$HOME/~}"
}

# start NAME: move the idea to started/ when its work begins.
_ideas_start() {
  emulate -L zsh
  _ideas_find start "$@" || return
  if [[ ${REPLY:h:t} == started ]]; then
    print -u2 -- "start: already started: ${REPLY/#$HOME/~}"
    return 1
  fi
  _ideas_move start "$REPLY" started || return
  print -r -- "Started: ${REPLY/#$HOME/~}"
}

# scrap NAME: delete the idea, from any folder, after confirming.
_ideas_scrap() {
  emulate -L zsh
  _ideas_find scrap "$@" || return
  local reply
  read -r "reply?scrap: delete ${REPLY/#$HOME/~}? [y/N] " || return 1
  if [[ $reply != [yY] ]]; then
    print -u2 -- 'scrap: nothing deleted'
    return 1
  fi
  command rm -- "$REPLY" || return
  print -r -- "Scrapped: ${REPLY/#$HOME/~}"
}

_ideas_chpwd() {
  emulate -L zsh
  local cmd
  if [[ $PWD == $_ideas_root || $PWD == $_ideas_root/* ]]; then
    for cmd in keep start scrap; do
      (( $_ideas_installed[(Ie)$cmd] )) && continue
      if (( $+functions[$cmd] || $+aliases[$cmd] || $+commands[$cmd] )); then
        print -u2 -- "ideas: existing $cmd command found; not replacing it"
        continue
      fi
      functions[$cmd]="_ideas_$cmd \"\$@\""
      _ideas_installed+=($cmd)
    done
  else
    for cmd in $_ideas_installed; do
      unfunction $cmd
    done
    _ideas_installed=()
  fi
}
autoload -Uz add-zsh-hook
add-zsh-hook chpwd _ideas_chpwd
_ideas_chpwd

if (( $+functions[compdef] )); then
  autoload -Uz _ideas
  compdef _ideas keep start scrap
fi
