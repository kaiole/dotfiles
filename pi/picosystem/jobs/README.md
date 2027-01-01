# Background jobs

In standalone Pi (TUI or RPC), ask Pi to run a long command in the background. The `job` tool returns
immediately; it doesn't launch a second model. For example:

```js
job({ name: "ci", command: "gh pr checks 42 --watch --interval 20", timeout: 1800 })
```

Use a foreground command without `&`. The command runs locally in Pi's
working directory, with Pi's shell path and command prefix, without a TTY
or interactive stdin. Names are unique within the session (`all` is
reserved). `timeout` is in seconds; omit it for no deadline.

| Command | Action |
| --- | --- |
| `/jobs` | List running and finished jobs, elapsed time, status and log paths. |
| `/jobs log ci` | Follow the last six lines above the editor, or show a snapshot in RPC. |
| `/jobs hide` | Hide the log without stopping the command. |
| `/jobs cancel ci` | Stop this command and its process group. |
| `/jobs cancel all` | Stop all running jobs in this Pi session. |

Esc interrupts the agent turn, **not** its jobs. Success, failure and
timeout deliver a result between tool batches or start a turn if idle.
If you interrupt a turn after a result arrives, Pi keeps the result in
the transcript without restarting the interrupted turn. A result arriving as a
failed or truncated response settles is also saved without restarting. Explicit job
cancellation also records a result without requesting another turn.
Stopping a local watcher does not cancel the remote work it watches.

The footer shows the oldest active job and the number of others. `woke`
keeps the host from sleeping due to inactivity and `notifi` defers completion
until the agent, jobs and workers finish. A job without a deadline can keep
the computer awake indefinitely. Check `/woke` before walking away.

The result includes elapsed time, exit code when available, and a tail
of combined stdout and stderr (100 lines or 8 KiB, whichever comes first).
The full log is private to your user in a temporary directory and grows
with command output. Quit, reload or session replacement stops running jobs
and removes logs. Jobs aren't persistent services. Don't daemonize or
detach subprocesses: Pi manages the foreground shell's process group.

Once a session switch or fork begins, results no longer start turns in
the outgoing session. If the switch fails or is cancelled, the jobs keep
running and their results stay in the transcript. Send another prompt to
resume automatic replies.

Jobs require the enabled built-in `bash` tool. **`job` is a separate tool**:
it uses local shell operations, not hooks or approval rules specific to
`bash`. Apply any such restrictions to both tools, or disable jobs. Treat
the output as untrusted data.

Jobs do not hold a thread checkout or send thread mail. Use a separate
standalone session for jobs, not an assigned thread or coordinator.
[`thread_status`](../threads/README.md#enable-and-start) can review earlier
inputs without leaving standalone mode. Wait for jobs and result delivery
before starting coordination or using `/tree`.
[Native agents](../harness/README.md) also require jobs and pending results
to drain first. Run `pi-check` for installed-host tests, including offline RPC delivery.
