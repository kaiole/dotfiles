# The CLI owns name resolution, state changes and trash confirmation.
_mem_in_workspace() {
  [[ $PWD == "$HOME/mem" || $PWD == "$HOME/mem/"* ]]
}

_mem_shortcut() {
  _mem_in_workspace || return 1
  command "$@"
}

typeset -gA _mem_shortcuts _mem_saved_comps _mem_saved_services
_mem_chpwd() {
  emulate -L zsh
  local action cli
  for action in keep start scrap retire restore; do
    if _mem_in_workspace; then
      if [[ -z ${_mem_shortcuts[$action]} ]]; then
        if whence -w -- "$action" >/dev/null; then
          print -u2 -- "mem: existing $action command found; not replacing it"
          continue
        fi
        case $action in
          keep|start|scrap) cli=idea ;;
          retire|restore) cli=mem ;;
        esac
        functions[$action]="_mem_shortcut $cli $action \"\$@\""
        _mem_shortcuts[$action]=${functions[$action]}
      fi
      if (( $+functions[compdef] )) && [[ ${functions[$action]} == ${_mem_shortcuts[$action]} ]] &&
         [[ ${_comps[$action]} != _mem_cli || ${_services[$action]} != "$action" ]]; then
        # Even absent commands can have stock compdefs (e.g. start on Linux).
        _mem_saved_comps[$action]=${_comps[$action]}
        _mem_saved_services[$action]=${_services[$action]}
        compdef _mem_cli "$action=$action"
      fi
    elif [[ -n ${_mem_shortcuts[$action]} ]]; then
      # A user may have redefined the shortcut (or its completion) since cd.
      if [[ ${functions[$action]} == ${_mem_shortcuts[$action]} ]]; then
        unfunction "$action"
      fi
      if (( $+functions[compdef] )) && [[ ${_comps[$action]} == _mem_cli && ${_services[$action]} == "$action" ]]; then
        if [[ -n ${_mem_saved_comps[$action]} ]]; then
          compdef "${_mem_saved_comps[$action]}" "$action"
        else
          compdef -d "$action"
        fi
        if [[ -n ${_mem_saved_services[$action]} ]]; then
          _services[$action]=${_mem_saved_services[$action]}
        else
          unset "_services[$action]"
        fi
      fi
      unset "_mem_shortcuts[$action]" "_mem_saved_comps[$action]" "_mem_saved_services[$action]"
    fi
  done
  return 0
}

if (( $+functions[compdef] )); then
  autoload -Uz _mem_cli
  compdef _mem_cli idea=idea mem=mem
fi
autoload -Uz add-zsh-hook
add-zsh-hook chpwd _mem_chpwd
_mem_chpwd
