import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { constants as os, homedir } from "node:os";
import { delimiter, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { BashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";

export function plain(text: string) {
  // Also discard terminal string payloads (e.g. Pi's APC cursor marker) and
  // stray controls left by incomplete sequences at either edge of the tail.
  const visible = text.replace(/(?:\x1b[P_X^\]]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "");
  return stripVTControlCharacters(visible).replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\ufff9-\ufffb\u{f0000}-\u{f0005}]/gu, "");
}

const MAX_BYTES = 8192;

// Never load the whole log, even for a single very long line.
export function tail(path: string, lines = 100) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return "[log unavailable: not a file]";
      const bytes = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
      const offset = stat.size - bytes.length;
      const length = readSync(fd, bytes, 0, bytes.length, offset);
      // A clipped UTF-8 character can leave at most three continuation bytes.
      let start = 0;
      while (offset && start < Math.min(length, 3) && (bytes[start] & 0xc0) === 0x80) start++;
      // Malformed UTF-8 can expand to three-byte replacement characters.
      const clean = Buffer.from(plain(bytes.toString("utf8", start, length)));
      let cut = Math.max(0, clean.length - MAX_BYTES);
      while ((clean[cut] & 0xc0) === 0x80) cut++;
      const output = clean.toString("utf8", cut).trimEnd().split("\n");
      const first = Math.max(0, output.length - lines);
      return (offset || cut || first ? "[earlier output omitted]\n" : "") + output.slice(first).join("\n");
    } finally { closeSync(fd); }
  } catch (error) {
    return `[log unavailable: ${(error as NodeJS.ErrnoException).code ?? "read error"}]`;
  }
}

export interface Job {
  name: string;
  log: string;
  started: number;
  controller: AbortController;
  done: Promise<void>;
  result?: {
    status: "completed" | "failed" | "cancelled" | "timed out";
    seconds: number;
    exitCode?: number;
    error?: string;
  };
}

export function summary(job: Job) {
  const result = job.result;
  const seconds = result?.seconds ?? Math.floor((Date.now() - job.started) / 1000);
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  const exit = result?.exitCode === undefined ? "" : ` · exit ${result.exitCode}`;
  return `${job.name} · ${result?.status ?? "running"} · ${elapsed}${exit}`;
}

// Pi's createLocalBashOperations doesn't expose a lifetime pipe or stop a
// redirected background child on normal exit. Start a watchdog *inside*
// our detached group instead. EOF on fd 3 means the shell exited or Pi died
// (even SIGKILL). Signal our own group, never a possibly reused leader PID.
// Only the watchdog keeps fd 3; the user's shell gets ordinary argv and EOF
// on stdin. exec preserves its real exit status, including signals.
const guard = `
  read -r go <&3 && [ "$go" = go ] || exit 1
  set +m
  trap '' HUP TERM
  (read -r stop || :; kill -KILL 0) <&3 >/dev/null 2>&1 &
  trap - HUP TERM
  exec 3<&- 2>&1
  exec "$@"
`;

export function jobShell(
  { shellPath, shellCommandPrefix }: { shellPath?: string; shellCommandPrefix?: string },
  resolve: typeof getShellConfig, agentDir: string,
): BashOperations {
  // getSettings() returns the raw path; Pi expands ~ before getShellConfig.
  const path = shellPath === "~" ? homedir() : shellPath?.startsWith("~/") ? join(homedir(), shellPath.slice(2)) : shellPath;
  const bin = join(agentDir, "bin");
  return { async exec(command, cwd, { onData, signal }) {
    const { shell, args, commandTransport = "argv" } = resolve(path);
    if (process.platform === "win32" || commandTransport !== "argv") throw Error("Jobs require a POSIX shell");
    const script = shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command;
    const current = process.env.PATH ?? "";
    const PATH = current.split(delimiter).includes(bin) ? current : [bin, current].filter(Boolean).join(delimiter);
    const child = spawn("/bin/sh", ["-c", guard, "pi-job", shell, ...args, script], {
      cwd, detached: true, env: { ...process.env, PATH }, stdio: ["ignore", "pipe", "ignore", "pipe"],
    });
    await once(child, "spawn");
    const gate = child.stdio[3] as Socket;
    gate.on("error", () => { /* cancelled before go */ }).resume();
    const abort = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        // As in Pi, freeze first on Darwin so a waiting shell can't start
        // the next command while the kernel signals the rest of the group.
        if (process.platform === "darwin") try { process.kill(-child.pid, "SIGSTOP"); } catch {}
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
      gate.end();
    };
    let drain: NodeJS.Timeout | undefined;
    let readError: Error | undefined;
    const output = child.stdout!;
    output.on("data", onData).once("error", err => { readError = err; abort(); });
    child.once("exit", () => {
      // Give process substitutions a short chance to flush, but a writer
      // that never stops must not keep a finished job alive indefinitely.
      if (output.closed) gate.end();
      else {
        output.once("close", () => gate.end());
        drain = setTimeout(() => {
          gate.end();
          // Drain queued bytes after the kill. Don't hang on an inherited
          // descriptor in a daemon that left our process group.
          drain = setTimeout(() => output.destroy(), 1000);
        }, 100);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else gate.write("go\n");
    try {
      const [code, killedBy] = await once(child, "close") as [number | null, NodeJS.Signals | null];
      signal?.throwIfAborted();
      if (readError) throw readError;
      return { exitCode: killedBy ? 128 + os.signals[killedBy] : code };
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(drain);
    }
  } };
}

export function start(shell: BashOperations, cwd: string, command: string, name: string, log: string, timeout?: number): Job {
  if (timeout !== undefined && !(timeout > 0 && timeout * 1000 <= 2_147_483_647)) {
    throw new RangeError("Invalid job timeout in seconds");
  }
  const fd = openSync(log, "wx", 0o600);
  // Esc only aborts the originating turn, not the job.
  const controller = new AbortController();
  const { signal } = controller;
  const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort("timed out"), timeout * 1000);
  const job: Job = { name, log, started: Date.now(), controller, done: Promise.resolve().then(run) };
  return job;

  async function run() {
    let exitCode: number | undefined;
    let error: string | undefined;
    try {
      signal.throwIfAborted();
      const result = await shell.exec(command, cwd, {
        signal,
        onData(chunk) {
          if (signal.aborted || job.result) return;
          try { writeFileSync(fd, chunk); }
          catch (err) { error = String(err); controller.abort("failed"); }
        },
      });
      if (result.exitCode !== null) exitCode = result.exitCode;
      else if (!signal.aborted) error = "Shell ended without an exit code.";
    } catch (err) {
      if (!signal.aborted) error = String(err);
    } finally {
      clearTimeout(timer);
      try { closeSync(fd); } catch (err) { error ??= String(err); }
    }
    const status = error !== undefined || signal.reason === "failed" ? "failed"
      : signal.reason === "timed out" ? "timed out"
      : signal.aborted ? "cancelled"
      : exitCode === 0 ? "completed" : "failed";
    job.result = { status, exitCode, error: error && plain(error), seconds: Math.round((Date.now() - job.started) / 1000) };
  }
}
