import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { setImmediate as yieldTurn, setTimeout as sleep } from "node:timers/promises";
import { Failure, type Turn } from "./turn.ts";

export interface Child {
  readonly signal: AbortSignal;
  send(packet: unknown): void;
  input(text: string): void;
  onMessage(listener: (packet: unknown) => void): void;
  onCancel(listener: () => void): void;
  exited: Promise<void>;
}

const commands = ["codex", "claude", "agy"] as const;
type Command = typeof commands[number];
export type Run = <T>(command: Command, args: string[], turn: Turn, work: (child: Child) => Promise<T>) => Promise<T>;

const MIB = 1024 * 1024;
const cancelled = () => new Failure("Native turn cancelled.");
const disconnected = () => new Failure("Native CLI stopped before the turn finished.");

function launch(command: Command, args: string[], cwd: string) {
  if (!commands.includes(command)) throw new Failure("Unknown native CLI.");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PI_")) delete env[key];
  if (env.AI_AGENT === "pi") delete env.AI_AGENT;
  delete env.OSC7577_TOKEN;
  delete env.NODE_OPTIONS;
  env.PATH = env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter);
  const unavailable = new Failure(`Cannot start ${command}. Check the working directory and install the official CLI on PATH.`);
  if (!env.PATH || process.platform === "win32") throw unavailable;
  try {
    const proc = spawn(command, args, { env, cwd, detached: true, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    if (proc.pid) return { proc, pid: proc.pid };
    proc.once("error", () => {}); // spawn reports ENOENT asynchronously
  } catch { /* never expose argv or system errors */ }
  throw unavailable;
}

// Never wait indefinitely for a stuck child or a descendant holding a pipe.
async function until(done: () => boolean, ms: number) {
  for (; ms > 0 && !done(); ms -= 20) await sleep(20);
  return done();
}

export const run: Run = async (command, args, turn, work) => {
  if (turn.signal.aborted) throw cancelled();
  if (/[\ud800-\udfff]/u.test(turn.text)) throw new Failure("Native prompts require valid Unicode.");
  const { proc, pid } = launch(command, args, turn.cwd);
  const { stdin, stdout } = proc;
  const connection = new AbortController();
  const { signal } = connection;
  let receive: ((packet: unknown) => void) | undefined;
  let interrupt: (() => void) | undefined;
  let failure: Failure | undefined;
  let closing = false, closed = false, forced = false;
  let resolveExit!: () => void, rejectExit!: (error: Failure) => void;
  const exited = new Promise<void>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });

  function disconnect() {
    if (signal.aborted) return;
    connection.abort();
    try { turn.onDisconnect?.(); } catch { fail(new Failure("Native dialog cleanup failed.")); }
  }
  function fail(error: unknown) {
    failure ??= error instanceof Failure ? error : new Failure("Invalid native CLI output.");
    rejectExit(failure);
    disconnect();
    return failure;
  }
  function cancel() {
    try { if (!signal.aborted) interrupt?.(); } catch { /* best effort before group teardown */ }
    fail(cancelled());
  }

  let inputLeft = 8 * MIB;
  function write(data: unknown, end: boolean) {
    if (signal.aborted || !stdin.writable) throw fail(disconnected());
    try {
      const text = end ? data : JSON.stringify(data);
      if (typeof text !== "string") throw new Failure("Invalid native CLI input.");
      inputLeft -= Buffer.byteLength(text) + (end ? 0 : 1);
      if (inputLeft < 0) throw new Failure("Native CLI input limit exceeded.");
      if (end) stdin.end(text);
      else stdin.write(text + "\n");
    } catch (error) { throw fail(error instanceof Failure ? error : new Failure("Cannot write to native CLI.")); }
  }
  const child: Child = {
    signal, exited,
    send(packet) { write(packet, false); },
    input(text) { write(text, true); },
    onMessage(listener) { receive = listener; },
    onCancel(listener) { interrupt = listener; },
  };

  // Reset inactivity only on whole JSON records. Decode after framing so split
  // UTF-8 is lossless and a long, slowly written line takes linear work.
  const idle = setTimeout(() => fail(new Failure("No native CLI event for five minutes.")), 300_000);
  const deadline = setTimeout(() => fail(new Failure("Native turn exceeded one hour.")), 3_600_000);
  const line = Buffer.allocUnsafe(4 * MIB);
  let size = 0, outputLeft = 64 * MIB, recordsLeft = 200_000;
  stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    try {
      outputLeft -= chunk.length;
      for (let start = 0; start < chunk.length && !failure;) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        if (outputLeft < 0 || size + end - start > line.length || recordsLeft <= 0) {
          throw new Failure("Native CLI output limit exceeded.");
        }
        size += chunk.copy(line, size, start, end);
        if (lf < 0) return;
        if (!isUtf8(line.subarray(0, size))) throw new Failure("Invalid native CLI encoding.");
        const packet: unknown = JSON.parse(line.toString("utf8", 0, size));
        if (!packet || typeof packet !== "object" || Array.isArray(packet) || !receive) {
          throw new Failure("Invalid native CLI record.");
        }
        start = lf + 1;
        size = 0;
        recordsLeft--;
        if (!closing) { idle.refresh(); receive(packet); }
      }
    } catch (error) { fail(error); }
  });

  // Either end can close first. Allow buffered stdout to drain even when the
  // launcher exits first, but do not strand a dialog or RPC on a missing EOF.
  let drain: NodeJS.Timeout | undefined;
  function draining() {
    if (!closing) drain ??= setTimeout(() => fail(disconnected()), 1_000);
    disconnect();
  }
  stdout.once("end", () => {
    if (size) fail(new Failure("Incomplete native CLI record."));
    draining();
  });
  proc.once("exit", (code, sig) => {
    if (code !== 0 && !(forced && (sig === "SIGTERM" || sig === "SIGKILL"))) {
      fail(new Failure("Native CLI failed. Check its version and sign-in outside Pi."));
    }
    draining();
  });
  proc.once("close", code => {
    closed = true;
    clearTimeout(drain);
    if (!stdout.readableEnded || size) fail(disconnected());
    else if (code === 0) resolveExit();
    else rejectExit(disconnected());
    disconnect();
  });
  const pipeFailure = () => { if (!closing) fail(disconnected()); };
  proc.on("error", pipeFailure);
  stdin.on("error", pipeFailure);
  stdout.on("error", pipeFailure);

  // The launcher may already be gone while tools remain in its process group.
  let gone = false;
  function group(sig: NodeJS.Signals | 0) {
    if (gone) return false; // don't address a recycled group id
    try { return process.kill(-pid, sig); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") gone = true;
      else fail(new Failure("Could not stop the native process group."));
      return false;
    }
  }
  function kill() {
    if (process.platform === "darwin") group("SIGSTOP");
    group("SIGKILL");
  }
  process.once("exit", kill);
  turn.signal.addEventListener("abort", cancel, { once: true });
  let result;
  try {
    // A print-mode adapter awaits exited itself. Give it a tick to finish;
    // a clean exit with an unresolved RPC or terminal event is still failure.
    const lost = exited.then(async () => { await yieldTurn(); throw disconnected(); });
    const task = Promise.resolve().then(() => { if (failure) throw failure; return work(child); });
    result = await Promise.race([task, lost]);
  } catch (error) {
    throw failure ?? (error instanceof Failure ? error : new Failure("Native turn failed."));
  } finally {
    closing = true;
    clearTimeout(drain);
    clearTimeout(idle);
    clearTimeout(deadline);
    turn.signal.removeEventListener("abort", cancel);
    disconnect();
    if (stdin.writable) stdin.end(); // flush any native interrupt first
    if (!await until(() => !group(0), 120)) {
      forced = true;
      if (group("SIGTERM") && !await until(() => !group(0), 300)) kill();
    }
    process.off("exit", kill);
    if (!await until(() => closed && !group(0), 500)) {
      fail(new Failure("Could not confirm native CLI shutdown."));
      stdin.destroy();
      stdout.destroy();
      proc.unref();
    }
  }
  if (turn.signal.aborted) throw cancelled();
  if (failure) throw failure;
  return result;
};
