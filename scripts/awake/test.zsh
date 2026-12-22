#!/usr/bin/env zsh
# Exercise the CLI in subshells with no live assertions or systemd unit.
emulate -L zsh
setopt no_unset
awake=${0:A:h}/awake

check() {
  local expected_rc=$1 expected=$2 actual rc
  shift 2
  actual=$(source "$awake" "$@")
  rc=$?
  if [[ $actual != "$expected" || $rc != $expected_rc ]]; then
    print -u2 -r -- "$*: expected '$expected' ($expected_rc), got '$actual' ($rc)"
    exit 1
  fi
}

expect_status() {
  local expected_rc=0 indicator=' 󰛐 '
  if [[ $1 == 'awake: off' ]]; then
    expected_rc=1
    indicator=''
  fi
  check "$expected_rc" "$1" status
  check 0 "$indicator" status --tmux
}

OSTYPE=darwin
pmset() { print -r -- "$assertions"; }
ps() {
  local pid
  for pid in ${(s:,:)@[-1]}; do
    print -r -- "$holders[$pid]"
  done
}
typeset -A holders=(
  11 'caffeinate -i /bin/sh -c printf "ready\n"; read -r _woke; exit 0'
  12 'claude:caffeinate -i -w 99'
  13 'claude:caffeinate -i'
  14 'caffeinate -d'
  15 'awake:caffeinate -i'
  16 'caffeinate'
  17 '/usr/bin/caffeinate -i -t 30'
  18 'caffeinate -s'
)
idle='PreventUserIdleSystemSleep named: "caffeinate command-line tool"'
assertions="  PreventUserIdleSystemSleep  1
  pid 10(powerd): [0x1] 01:00:00 $idle
  pid 11(caffeinate): [0x2] 00:01:00 $idle
  pid 12(caffeinate): [0x3] 00:01:00 $idle
  pid 13(caffeinate): [0x4] 00:01:00 $idle
  pid 14(caffeinate): [0x5] 00:01:00 PreventUserIdleDisplaySleep named: \"display\""
expect_status 'awake: off'
assertions+=$'\n  pid 90(mini): [0x6] 00:01:00 PreventUserIdleSystemSleep named: "mini Caffeine"'
expect_status 'awake: on (Mini Caffeine)'
assertions+="
  pid 15(caffeinate): [0x7] 00:01:00 $idle
  pid 16(caffeinate): [0x8] 00:01:00 $idle
  pid 17(caffeinate): [0x9] 00:01:00 $idle"
expect_status 'awake: on (awake, Mini Caffeine, caffeinate)'
for pid in 16 17; do
  assertions="  pid $pid(caffeinate): [0x8] 00:01:00 $idle"
  expect_status 'awake: on (caffeinate)'
done
assertions='  PreventSystemSleep  0
  pid 18(caffeinate): [0xa] 00:01:00 PreventSystemSleep named: "caffeinate command-line tool"'
expect_status 'awake: off'
assertions=${assertions/PreventSystemSleep  0/PreventSystemSleep  1}
expect_status 'awake: on (caffeinate)'

OSTYPE=linux-gnu
hash systemd-run=/bin/false systemd-inhibit=/bin/false
systemctl() { print -- 42; }
systemd-inhibit() { print -r -- "$locks"; }
locks='[{"pid":43,"what":"sleep","mode":"block","who":"awake"}]'
expect_status 'awake: off'
locks=${locks/43/42}
expect_status 'awake: on'
print -- 'awake status tests passed'
