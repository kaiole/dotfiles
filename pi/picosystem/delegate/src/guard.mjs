import childProcess from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { isMainThread } from "node:worker_threads";

// Node also preloads --import in worker threads. Only the CLI owns fd 3;
// don't forward this preload through child_process.fork's default execArgv.
if (isMainThread) {
  process.execArgv.splice(0, 2);
  const parent = Number(new URL(import.meta.url).searchParams.get("parent"));
  const pipe = new Socket({ fd: 3, readable: true, writable: false });
  let started = false;
  let stopping = false;
  function stop() {
    if (!started) process.exit(1);
    if (stopping) return;
    stopping = true;
    process.kill(-process.pid, "SIGTERM");
    setTimeout(() => process.kill(-process.pid, "SIGKILL"), 5000).unref();
  }
  pipe.on("error", stop).on("end", stop).on("close", stop);
  process.stdout.on("error", stop);
  process.stderr.on("error", stop);

  const [go] = await once(pipe, "data");
  if (go.length !== 1 || go[0] !== 1 || process.ppid !== parent) process.exit(1);
  started = true;
  pipe.unref();

  // Pi 1.12's Bash backend uses detached spawn with three descriptors.
  // Keep its own group (needed for timeouts) but give it a watchdog in
  // that group. EOF on fd 3 means either the shell exited or Pi died,
  // even on SIGKILL or a JSON output error. The watchdog holds the owner
  // pipe on fd 4 until cleanup. Never signal a PID read from disk or IPC.
  // In a POSIX subshell $$ is still the original shell's PID (our PGID).
  const command = `
    read -r go <&3 && [ "$go" = go ] || exit 1
    (read -r stop; kill -KILL -$$) <&3 >/dev/null 2>&1 &
    exec 3<&- 4<&-
    exec "$@"
  `;
  const { spawn } = childProcess;
  childProcess.spawn = function (file, args, options) {
    if (!options?.detached || !Array.isArray(options.stdio) || options.stdio.length !== 3) {
      return spawn(...arguments);
    }
    const child = spawn("/bin/sh", ["-c", command, "worker-gate", file, ...args],
      { ...options, stdio: [...options.stdio, "pipe", 3] });
    if (!child.pid) return child;
    const gate = child.stdio[3];
    gate.on("error", () => { /* cancelled before go */ });
    child.once("spawn", () => stopping ? gate.destroy() : gate.write("go\n"));
    child.once("exit", () => {
      // Preserve Pi's post-exit drain (100 ms of idle time, not a fixed
      // deadline). Once Pi closes both streams, stop even redirected
      // background writers. Child 'close' itself depends on this gate.
      const pending = [child.stdout, child.stderr].filter(s => s && !s.closed);
      let left = pending.length;
      if (!left) gate.destroy();
      for (const stream of pending) stream.once("close", () => { if (!--left) gate.destroy(); });
    });
    return child;
  };
  syncBuiltinESMExports();
}
