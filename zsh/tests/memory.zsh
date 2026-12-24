# Run with env -u FPATH zsh -f zsh/tests/memory.zsh.
emulate -L zsh
setopt errexit

zsh_dir=${${(%):-%x}:A:h:h}
test_home=$(mktemp -d)
export HOME=$test_home
trap 'command rm -rf -- "$test_home"' EXIT
export PATH="$HOME/bin:$PATH"
export XDG_CACHE_HOME="$HOME/.cache"
unset ZSH_COMPDUMP
mkdir -p "$HOME/bin" "$HOME/mem/ideas" "$HOME/memory" "$HOME/cfc"

# Stand-ins for the installed executables. Print each argument separately.
for cli in idea mem; do
  command tee "$HOME/bin/$cli" >/dev/null <<'EOF'
#!/bin/sh
if [ "$1" = complete ]; then
  case "$2" in
    scrap) exit 0 ;;
    *) printf '%s\n' "${0##*/}-$2" 'active/a name' ;;
  esac
else
  printf '<%s>\n' "${0##*/}" "$@"
fi
EOF
  chmod +x "$HOME/bin/$cli"
done

fail() { print -u2 -r -- "FAIL: $*"; exit 1; }
shortcuts=(keep start scrap retire restore)
cd "$HOME/memory"
source "$zsh_dir/.zshrc"
[[ -d $HOME/cfc && -z ${aliases[cfc]} ]] || fail 'cfc folder or alias'
typeset -A original_comps original_services
for action in $shortcuts; do
  (( ! $+functions[$action] )) || fail "$action exposed outside ~/mem"
  [[ ${_comps[$action]} != _mem_cli ]] || fail "$action completion exposed outside ~/mem"
  original_comps[$action]=${_comps[$action]}
  original_services[$action]=${_services[$action]}
done
[[ ${_comps[idea]} == _mem_cli && ${_comps[mem]} == _mem_cli ]] || fail 'global compdefs'

# Exercise completion dispatch without a terminal. compadd gets the array
# containing the actual elements Zsh will quote when inserting a completion.
compadd() {
  if [[ $1 == -a ]]; then
    local -a values=("${(@P)2}")
    print -rl -- "${values[@]}"
  else
    [[ $1 == -- ]] && shift
    print -rl -- "$@"
  fi
}
complete() {
  local service=$1
  shift
  local -a words=("$service" "$@" '')
  local CURRENT=$#words
  "${_comps[$service]}"
}
[[ $(complete idea) == $'new\nlist\nkeep\nstart\nscrap\nrestore' ]] || fail 'idea actions'
[[ $(complete mem) == $'new\nlist\nretire\nrestore' ]] || fail 'mem actions'
[[ $(complete mem list) == $'--all\n--json' ]] || fail 'list flags'
[[ $(complete idea restore) == $'idea-restore\nactive/a name' ]] || fail 'qualified name'
[[ $(complete mem restore) == $'mem-restore\nactive/a name' ]] || fail 'retired names'
[[ -z $(complete idea scrap) ]] || fail 'empty completion'
[[ -z $(complete mem new) ]] || fail 'new takes a fresh slug, not an existing name'

cd "$HOME/mem/ideas"
for action in $shortcuts; do
  case $action in
    keep|start|scrap) cli=idea ;;
    *) cli=mem ;;
  esac
  args=('active/a name' -- '')
  [[ $("$action" "${args[@]}") == "$(command "$cli" "$action" "${args[@]}")" ]] || fail "$action delegation"
  [[ ${_comps[$action]} == _mem_cli ]] || fail "$action compdef"
  [[ $(complete "$action") == "$(complete "$cli" "$action")" ]] || fail "$action completion"
done
[[ -z $(complete keep extra) ]] || fail 'only one name'
source "$zsh_dir/.zshrc"
[[ ${_comps[keep]} == _mem_cli ]] || fail 'reloading inside ~/mem'
# Leave redefinitions alone, along with any pre-existing commands.
functions[keep]='print custom'
compdef custom keep
cd "$HOME"
[[ $(keep) == custom && ${_comps[keep]} == custom ]] || fail 'removed a redefinition'
for action in start scrap retire restore; do
  (( ! $+functions[$action] )) || fail "$action not removed"
  [[ ${_comps[$action]} == ${original_comps[$action]} &&
     ${_services[$action]} == ${original_services[$action]} ]] || fail "$action compdef not restored"
done
aliases[start]='print alias'
printf '#!/bin/sh\nexit 0\n' > "$HOME/bin/scrap"
chmod +x "$HOME/bin/scrap"
cd "$HOME/mem"
[[ $(keep) == custom && ${aliases[start]} == 'print alias' ]] || fail 'clobbered existing function or alias'
(( ! $+functions[start] && ! $+functions[scrap] )) || fail 'shadowed existing command'
print 'Zsh memory integration passed'
