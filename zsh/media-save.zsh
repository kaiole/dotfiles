# Expose `save` only in ~/media itself, never in its children.
_media_save_impl() {
  emulate -L zsh
  if [[ $PWD != "$HOME/media" ]]; then
    print -u2 -- 'save: available only in ~/media'
    return 1
  fi
  if (( $# != 1 )) || [[ -z $1 || $1 == */* || $1 == . || $1 == .. ]]; then
    print -u2 -- 'usage: save NAME (a filename, not a path)'
    return 1
  fi
  local name=$1
  [[ $name == *.mkv ]] || name+=.mkv
  local -a recordings
  # Regular files only, newest modification time first; include hidden files.
  recordings=("$HOME/media/obs/"*.mkv(ND.om))
  if (( ! ${#recordings} )); then
    print -u2 -- 'save: no .mkv recordings in ~/media/obs'
    return 1
  fi
  local src=$recordings[1] dest="$HOME/media/saved/$name"
  if [[ -e $dest || -L $dest ]]; then
    print -u2 -- "save: destination already exists: $dest"
    return 1
  fi
  if (( ! $+commands[fuser] )); then
    print -u2 -- 'save: fuser is required to check for open recordings'
    return 1
  fi
  if command fuser -s "$src"; then
    print -u2 -- 'save: recording is open in a process; stop OBS recording or close the file first'
    return 1
  fi
  command mkdir -p -- "$HOME/media/saved" || return
  # No clobber, including if a destination appears after the check above.
  command mv -n -- "$src" "$dest" || return
  if [[ -e $src ]]; then
    print -u2 -- 'save: file was not moved (destination may already exist)'
    return 1
  fi
  print -r -- "Saved: $dest"
}

_media_save_chpwd() {
  if [[ $PWD == "$HOME/media" ]]; then
    if [[ ${_media_save_installed:-0} != 1 ]]; then
      if (( $+functions[save] || $+aliases[save] || $+commands[save] )); then
        print -u2 -- 'media-save: existing save command found; not replacing it'
        return
      fi
      functions[save]='_media_save_impl "$@"'
      typeset -g _media_save_installed=1
    fi
  elif [[ ${_media_save_installed:-0} == 1 ]]; then
    unfunction save
    unset _media_save_installed
  fi
}
autoload -Uz add-zsh-hook
add-zsh-hook chpwd _media_save_chpwd
_media_save_chpwd
