# woke

Keep Linux or macOS awake while pi works. Allow normal automatic sleep when pi is idle.

## Load

[Dotfiles settings](../../config/settings.json) already load this package.
[Check for workers](../../AGENTS.md) before reloading.

Without those settings, load it for one session:

```sh
pi -e ~/dotfiles/pi/picosystem/woke/index.ts
```

To enable globally:

```sh
pi install ~/dotfiles/pi/picosystem/woke
```

Then run `/reload` in an existing pi session. No reboot or Hyprland configuration change is needed. `/woke` reports this session's inhibitor status.

Linux requires `systemd-inhibit`, a running systemd-logind and permission to acquire idle inhibitors. The idle suspend policy must respect them (see below). macOS uses the built-in `caffeinate -i`. Other platforms are inactive. Both [woke](index.ts) and [notifi](../notifi/index.ts) import [activity.ts](../activity.ts) from this checkout; keep it next to their package directories.

## Behavior

- Acquires an idle inhibitor on `agent_start` and waits for acquisition confirmation.
- Keeps it through model waits, tool calls, retries, and queued follow-ups. Releases after `agent_settled`, not `agent_end`, and only once delegate workers and managed shell jobs have drained and no result started a new turn.
- Also covers manual and automatic compaction.
- Releases during blocking extension UI prompts if no workers or jobs remain and reacquires when they close if work remains.
- Releases on shutdown, reload, or session replacement.
- Each pi process holds its own lock. A settled coordinator waiting for child threads releases its lock; the children keep theirs while working. Quiet stops and idle alerts affect [notifications](../../../scripts/notifi/docs/features/lifecycle.md#pi), not sleep.
- Reports acquisition failure or unexpected inhibitor exit without stopping the task. Check the warning before walking away; it does not silently claim protection or retry forever.

The [inhibitor](inhibitor.ts) wraps a shell waiting on a private stdin pipe. Closing that pipe ends the shell and releases the lock. If pi crashes or receives SIGKILL, the kernel closes the pipe automatically. There are no persistent settings, lock files, or background daemons.

## Scope

This blocks **idle-triggered** sleep, not lid-close sleep, explicit suspend, shutdown, or critical-battery actions. It affects the machine running pi, not a laptop connected to a remote pi process over SSH.

Idle means pi has settled or is waiting in a blocking extension UI prompt and no managed workers or jobs remain. A hung tool, job or network request still counts as work until cancelled. [Jobs](../jobs/README.md) keep the inhibitor even after Esc; use `/jobs cancel <name>` to stop one. Unmanaged commands detached from a shell do not keep the inhibitor. Standalone `!` shell commands and `/tree` summaries are outside the agent-task lifecycle and are not covered.

By default Hypridle applies logind idle inhibitors to **all** listeners. This repo's [hypridle.conf](../../../hypr/hypridle.conf) instead checks them in the suspend condition only. The screen can still blank at 10 minutes and lock at 15. After 30 minutes idle, suspend waits for work to finish and retries every minute unless input cancels the wait.

## Tests

```sh
cd ~/dotfiles/pi/picosystem/woke
npm test
```

[Tests](test/) use stub executables and real holder processes to check independent sessions, missing executables and cleanup after SIGKILL. `pi-check` also exercises the installed Pi event bus and prompt wrapper, and briefly takes real idle locks during the offline RPC session. On Linux with logind, `WOKE_TEST_SYSTEMD=1 npm test` tests native inhibitors instead of stubs. No test requests suspend or changes sleep settings.
