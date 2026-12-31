import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, type JsonAgentSessionEvent, type UsageRecord } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { WorkerBinding, WorkerLease, WorkerOwner, WorkerSpec } from "../../workers.ts";
import { NAME, type Loadout } from "./agents.ts";
import type { Selection } from "./selection.ts";
import { renderPreloadedSkills } from "./skills.ts";

const RULES = "You are a subagent. No human reads this session. Your final message is returned to the parent agent as your result. If you are blocked, state exactly what you need and stop. You share the checkout with the parent and possibly other workers: edit only files your task concerns, and do not commit, stash, checkout, reset or rebase.";
const CANCELLED = "cancelled";

export type Status = "queued" | "running" | "done" | "failed" | "cancelled";
export interface Meta { name: string; loadout: Loadout; previous?: Selection[]; sessionId: string; status: Status; owner?: WorkerOwner }

export function describe({ name, loadout, previous = [] }: Meta): string {
  const route = [...previous, loadout].map(({ model, thinking }) => `${model} ${thinking}`).join(" → ");
  return `${name} · ${loadout.agent} · ${route}`;
}

export function selectionDetails({ loadout: { agent, model, thinking }, previous }: Meta) {
  return { agent, model, thinking, previous: previous?.slice() ?? [] };
}

export interface Task { name: string; dir: string; meta: Meta; child?: ChildProcess; cause?: string }
export interface Outcome { ok: boolean; text: string; usage: Usage; details: Record<string, unknown> }
interface Hooks {
  background?: boolean;
  resume?: boolean;
  signal?: AbortSignal;
  lease?: WorkerLease;
  onUpdate?: (text: string) => void;
  onUsage?: (record: UsageRecord) => void;
  onFinish: (outcome: Outcome) => void;
}
interface Entry { task: Task; message: string; hooks: Hooks; abort: () => void }
type Activity = (active: number, queued: number, managed: number) => void;

/** The same pi that runs the parent, also when it was started as `node cli.js`. */
export function piInvocation(args: string[]): string[] {
  const script = process.argv[1];
  if (script && !script.startsWith("/$bunfs/") && existsSync(script) && /(?:^|\/)cli\.(?:js|ts)$/.test(script)) {
    return [process.execPath, script, ...args];
  }
  if (!/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) return [process.execPath, ...args];
  return ["pi", ...args];
}

function spawnPi(cwd: string, args: string[], managed: boolean): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, PI_SUBAGENT: "1" };
  if (!managed) {
    const [command, ...argv] = piInvocation(args);
    return spawn(command!, argv, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env });
  }

  // Never fall back to PATH or run inherited preloads ahead of the launch gate.
  const cli = process.argv[1] && realpathSync(process.argv[1]); // includes .bin/pi
  if (!cli || !/^cli\.[jt]s$/.test(basename(cli)) || !statSync(cli).isFile() || !/^node(js)?$/.test(basename(process.execPath))) {
    throw new Error("Managed workers require the standalone Node Pi CLI");
  }
  delete env.NODE_OPTIONS;
  delete env.PI_THREADS_TOKEN;
  const guard = new URL("./guard.mjs", import.meta.url);
  guard.searchParams.set("parent", String(process.pid));
  return spawn(process.execPath, ["--import", guard.href, cli, ...args], {
    cwd, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"], env,
  });
}

function workerArgs(dir: string, l: Loadout, sessionId: string, message: string, resume = false): string[] {
  return [
    "--mode", "json", "--no-extensions", ...l.extensions.flatMap((e) => ["-e", e]), "--no-prompt-templates",
    ...(l.extensions.includes("builtin:mcp") ? [] : ["--no-mcp"]),
    "-e", fileURLToPath(new URL("./worker-selection.ts", import.meta.url)),
    "--tools", l.tools.join(","), "--thinking", l.thinking, "--provider", l.model.split("/", 1)[0], "--model", l.model,
    // --session-id creates a new conversation if the file disappears while queued.
    "--session-dir", join(dir, "session"), resume ? "--session" : "--session-id", sessionId,
    "--append-system-prompt", join(dir, "prompt.md"), l.approveProject ? "--approve" : "--no-approve",
    // pi reads a message starting with @ as a file to attach, even after --.
    "--", message.startsWith("@") ? ` ${message}` : message,
  ];
}

// A task can still be draining its pipes after the CLI has exited.
function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
  try { return process.kill(-child.pid, signal); } catch { return false; }
}

function kill(child: ChildProcess): void {
  if (!signalGroup(child, "SIGTERM")) return;
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), 5000).unref();
  child.once("exit", () => clearTimeout(timer));
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function addUsage(sum: Usage, usage: Usage | undefined): void {
  if (!usage) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning", "cacheWrite1h"] as const) {
    if (usage[key] !== undefined) sum[key] = (sum[key] ?? 0) + usage[key];
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) sum.cost[key] += usage.cost?.[key] ?? 0;
}

function summarize(args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const value = a.command ?? a.path ?? a.pattern ?? a.query ?? a.url ?? Object.values(a).find((v) => typeof v === "string") ?? "";
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** One parent session's workers: at most `concurrency` run, the rest wait in FIFO order. */
export class Runner {
  readonly root: string;
  disposed = false;
  private concurrency: number;
  private inactivityMs: number;
  private onChange: Activity;
  private warn?: (text: string) => void;
  private tasks = new Map<string, Task>();
  private reserving = new Map<Task, {
    cancel: AbortController; signal: AbortSignal; transfer: Promise<void>; release: () => void;
  }>();
  private shutdownSignal = new AbortController();
  private queue: Entry[] = [];
  private live = new Map<Task, Entry>();
  private finalizing = new Map<Entry, Promise<void>>();
  private retry?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private onExit = () => {
    for (const task of this.live.keys()) if (task.child) signalGroup(task.child, "SIGTERM");
  };

  constructor(root: string, concurrency: number, inactivityMs: number, onChange: Activity, warn?: (text: string) => void) {
    this.root = root;
    this.concurrency = concurrency;
    this.inactivityMs = inactivityMs;
    this.onChange = onChange;
    this.warn = warn;
    process.on("exit", this.onExit);
  }

  private exists(name: string): boolean { return this.tasks.has(name) || existsSync(join(this.root, name)); }

  create(name: string | undefined, loadout: Loadout, owner?: WorkerOwner): Task {
    if (name === undefined) {
      let n = 1;
      while (this.exists(`${loadout.agent}-${n}`)) n++;
      name = `${loadout.agent}-${n}`;
    } else if (!NAME.test(name)) {
      throw new Error(`Invalid name '${name}': use up to 64 letters, digits, '.', '_' or '-'.`);
    } else if (this.exists(name)) {
      throw new Error(`A subagent named '${name}' already exists in this session. Use subagent_continue to message it.`);
    }
    const dir = join(this.root, name);
    mkdirSync(join(dir, "session"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "prompt.md"), [loadout.systemPrompt, renderPreloadedSkills(loadout.skills), RULES].filter(Boolean).join("\n\n") + "\n");
    const task: Task = { name, dir, meta: { name, loadout, owner, sessionId: randomUUID(), status: "queued" } };
    this.tasks.set(name, task);
    this.save(task);
    return task;
  }

  // Reserve the name too: a concurrent continuation must not race a
  // pending SQLite retry and start the same conversation a second time.
  async reserve(task: Task, binding: WorkerBinding, spec: WorkerSpec, signal?: AbortSignal) {
    const cancel = new AbortController();
    const stop = AbortSignal.any([this.shutdownSignal.signal, cancel.signal, ...(signal ? [signal] : [])]);
    let release!: () => void;
    const transfer = new Promise<void>(resolve => { release = resolve; });
    this.reserving.set(task, { cancel, signal: stop, transfer, release });
    try {
      return await binding.enqueue(spec, stop);
    } catch (error) {
      this.reserving.delete(task);
      release();
      // Keep a previous completed invocation intact if continuing it failed.
      if (task.meta.status === "queued") {
        const result = this.result(task, stop.aborted ? CANCELLED : `could not enqueue worker: ${error}`, emptyUsage(), "", "");
        this.setStatus(task, result.status);
      }
      throw error;
    }
  }

  /** A finished task of this session, from memory or from its meta.json after a reload or resume. */
  load(name: string): Task {
    let task = this.tasks.get(name);
    if (!task) {
      const file = join(this.root, name, "meta.json");
      if (basename(name) !== name || name.startsWith(".") || !existsSync(file)) throw new Error(`No subagent named '${name}' in this session.`);
      task = { name, dir: join(this.root, name), meta: JSON.parse(readFileSync(file, "utf8")) as Meta };
    }
    // A case-insensitive volume can resolve two spellings to one transcript.
    if (task.meta.name !== name) throw new Error(`Use the exact subagent name '${task.meta.name}'.`);
    // A restart cannot prove that a managed worker stopped or finalized.
    if (this.unverified(task)) {
      throw new Error(`Unverified worker '${name}' after restart. Inspect its files and start a fresh worker.`);
    }
    if (this.reserving.has(task)) throw new Error(`Subagent '${name}' is awaiting a worker reservation.`);
    if (this.live.has(task) || this.queue.some(e => e.task === task) || [...this.finalizing.keys()].some(e => e.task === task)) {
      throw new Error(`Subagent '${name}' is still ${task.meta.status}. Wait for its result or cancel it.`);
    }
    this.tasks.set(name, task);
    return task;
  }

  private unverified(task: Task) {
    return task.meta.owner && !this.tasks.has(task.name) && ["queued", "running"].includes(task.meta.status);
  }

  status(task: Task) {
    return this.unverified(task) ? "unverified after restart" : task.meta.status;
  }

  list(): Task[] {
    return (existsSync(this.root) ? readdirSync(this.root) : []).flatMap((name) => {
      try { return [this.tasks.get(name) ?? { name, dir: join(this.root, name), meta: JSON.parse(readFileSync(join(this.root, name, "meta.json"), "utf8")) as Meta }]; }
      catch { return []; }
    });
  }

  start(task: Task, message: string, hooks: Hooks): void {
    // Hold the reservation across the await in Delegate. Background work
    // detaches from the tool signal only once the transfer is complete.
    const reservation = this.reserving.get(task);
    this.reserving.delete(task);
    reservation?.release();
    const abort = () => this.cancel(task.name);
    const signal = hooks.lease ? AbortSignal.any([hooks.lease.signal, ...(hooks.signal ? [hooks.signal] : [])]) : hooks.signal;
    const entry = { task, message, hooks: { ...hooks, signal }, abort };
    task.cause = undefined;
    try { this.setStatus(task, "queued"); }
    catch (error) {
      this.finish(entry, `could not queue worker: ${error}`);
      return this.pump();
    }
    this.queue.push(entry);
    if (this.disposed || reservation?.signal.aborted || signal?.aborted) return void abort();
    signal?.addEventListener("abort", abort, { once: true });
    this.pump();
  }

  get hasBackground(): boolean {
    return [...this.live.values(), ...this.queue, ...this.finalizing.keys()].some(({ hooks }) => hooks.background);
  }

  /** A queued task is just removed; a running one is killed. */
  cancel(name: string): boolean {
    const pending = this.tasks.get(name);
    const reservation = pending && this.reserving.get(pending);
    if (reservation) {
      reservation.cancel.abort();
      return true;
    }
    const index = this.queue.findIndex((entry) => entry.task.name === name);
    if (index >= 0) {
      if (index === 0) {
        clearTimeout(this.retry);
        this.retry = undefined;
      }
      this.finish(this.queue.splice(index, 1)[0]!, CANCELLED);
      this.pump();
      return true;
    }
    const task = [...this.live.keys()].find((t) => t.name === name);
    if (!task?.child) return false;
    if (!task.cause) {
      task.cause = CANCELLED;
      kill(task.child);
    }
    return true;
  }

  dispose(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.disposed = true;
    this.shutdownSignal.abort();
    clearTimeout(this.retry);
    for (const entry of this.queue.splice(0)) this.finish(entry, CANCELLED);
    // Wait for final metadata writes before a reload can continue the same task.
    await Promise.all([...this.live.keys()].map((task) => new Promise<void>((resolve) => {
      task.child!.once("close", () => resolve());
      this.cancel(task.name);
    })));
    // A lease can commit just before abort and still be crossing the
    // await in Delegate. start() will synchronously queue its cancellation.
    await Promise.all([...this.reserving.values()].map(r => r.transfer));
    await Promise.all(this.finalizing.values());
    process.off("exit", this.onExit);
  }

  private pump(retrying?: Entry): void {
    if (this.disposed) return;
    while (!this.retry && this.live.size < this.concurrency && this.queue.length) {
      const entry = this.queue[0]!;
      // A shared signal can already be aborted while other listeners are still firing.
      if (entry.hooks.signal?.aborted) {
        this.finish(this.queue.shift()!, CANCELLED);
        continue;
      }
      const lease = entry.hooks.lease;
      if (lease) {
        let admitted: boolean;
        try { admitted = lease.admit(); }
        catch (error) {
          if (this.queue[0] === entry) this.finish(this.queue.shift()!, `worker admission failed: ${error}`);
          continue;
        }
        if (this.queue[0] !== entry) continue; // aborted during admission
        if (!admitted) {
          this.retry = setTimeout(() => { this.retry = undefined; this.pump(entry); }, 400);
          if (retrying === entry) return; // no activity change while deferred
          break;
        }
      }
      this.launch(this.queue.shift()!);
    }
    this.queue.forEach((entry, i) => entry.hooks.onUpdate?.(`queued (${i} ahead)`));
    const managed = [...this.live.values(), ...this.queue].filter(({ hooks }) => hooks.lease).length + this.finalizing.size;
    this.onChange(this.live.size + this.finalizing.size, this.queue.length, managed);
  }

  private launch(entry: Entry): void {
    const { task, message, hooks } = entry;
    let child: ChildProcess;
    try {
      child = spawnPi(task.meta.loadout.cwd, workerArgs(task.dir, task.meta.loadout, task.meta.sessionId, message, hooks.resume), !!hooks.lease);
    } catch (error) {
      this.finish(entry, `could not start pi: ${error}`);
      return;
    }
    task.child = child;
    this.live.set(task, entry);
    const fail = (reason: string) => {
      if (task.cause) return;
      task.cause = reason;
      kill(child);
    };
    const began = Date.now();
    const usage = emptyUsage();
    let last: AssistantMessage | undefined;
    let aborted: boolean | undefined;
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        task.cause ??= `no event for ${this.inactivityMs / 1000} s (inactivity timeout)`;
        kill(child);
      }, this.inactivityMs);
    };
    // Account per response, including work completed before cancellation or a model switch.
    const record = (part: Usage | undefined, source: Pick<AssistantMessage, "provider" | "model"> | undefined) => {
      if (!part) return;
      addUsage(usage, part);
      if (this.disposed || !hooks.onUsage) return;
      const [provider, ...id] = task.meta.loadout.model.split("/");
      hooks.onUsage({ kind: "subagent", note: task.name, provider: source?.provider ?? provider, model: source?.model ?? id.join("/"), usage: part });
    };
    const onLine = (line: string) => {
      let event: JsonAgentSessionEvent;
      try { event = JSON.parse(line); } catch { return; } // stdout is JSONL; skip anything else
      arm();
      if (event.type === "message_end" && event.message.role === "assistant") {
        last = event.message;
        record(last.usage, last);
      } else if (event.type === "message_end" && event.message.role === "toolResult") {
        record(event.message.usage, last);
      } else if (event.type === "compaction_end") {
        record(event.result?.usage, last);
      } else if (event.type === "entry_appended" && event.entry.type === "usage") {
        record(event.entry.usage, event.entry);
      } else if (event.type === "agent_settled") {
        aborted = event.aborted;
      } else if (event.type === "tool_execution_start") {
        hooks.onUpdate?.(`${event.toolName} ${summarize(event.args)} · ${Math.round((Date.now() - began) / 1000)}s · ${usage.totalTokens} tokens`);
      }
    };
    arm();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      for (let i = stdout.indexOf("\n"); i >= 0; i = stdout.indexOf("\n")) {
        onLine(stdout.slice(0, i));
        stdout = stdout.slice(i + 1);
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-64_000);
      try { appendFileSync(join(task.dir, "stderr.log"), chunk); }
      catch (error) { fail(`could not save stderr: ${error}`); }
    });
    // The guard pipe also stays open in the shell watchdog. 'close',
    // unlike 'exit', waits for that cleanup before releasing a lease.
    const gate = child.stdio?.[3] as Socket | undefined;
    gate?.on("error", error => fail(`worker launch pipe: ${error.message}`));
    const registration = new AbortController();
    let ended = false;
    const end = (code: number | null, signal: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      registration.abort();
      if (stdout) onLine(stdout);
      clearTimeout(timer);
      this.live.delete(task);
      task.child = undefined;
      const text = (last?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
      const stop = last?.stopReason;
      const cause = task.cause
        ?? (code !== 0 ? `exit code ${code ?? signal}` : undefined)
        ?? (!last ? "no reply from the model" : undefined)
        ?? (stop === "error" || stop === "aborted" || stop === "length" ? `stop reason ${stop}${last?.errorMessage ? ` (${last.errorMessage})` : ""}` : undefined)
        ?? (aborted !== false ? "the run did not settle" : undefined)
        ?? (!text ? "the final message has no text" : undefined);
      this.finish(entry, cause, usage, text, stderr);
      this.pump();
    };
    child.on("error", (error) => {
      task.cause ??= `could not start pi: ${error.message}`;
      if (child.pid === undefined) end(null, null);
    });
    child.on("close", end);
    if (!child.pid) return; // asynchronous spawn error
    const register = async (pid: number) => {
      this.setStatus(task, "running");
      if (hooks.lease) {
        if (!gate) throw new Error("Missing worker launch pipe");
        await hooks.lease.started(pid, registration.signal);
        if (ended || task.cause) return;
        gate.write("\x01");
      }
      hooks.onUpdate?.("running");
    };
    void register(child.pid).catch(error => {
      if (!ended) fail(`could not start pi: ${error}`);
    });
  }

  private finish(entry: Entry, cause: string | undefined, usage = emptyUsage(), text = "", stderr = ""): void {
    const { task, hooks } = entry;
    hooks.signal?.removeEventListener("abort", entry.abort);
    const result = this.result(task, cause, usage, text, stderr);
    const deliver = (final = result, discard = false) => {
      this.finalizing.delete(entry);
      try { this.setStatus(task, discard ? "cancelled" : final.status); }
      catch (error) {
        // setStatus already updated memory. The ledger may have published
        // this exact answer; don't overwrite result.md or contradict it.
        const warning = `Subagent ${task.name}: could not save worker status: ${error}`;
        try { appendFileSync(join(task.dir, "stderr.log"), warning + "\n"); } catch { /* also unwritable */ }
        if (!this.disposed) this.warn?.(warning);
      }
      hooks.onFinish(discard ? {
        ok: false, usage, details: { name: task.name, status: "cancelled" },
        text: "Worker result discarded: the assignment stopped or changed.",
      } : final.outcome);
      if (hooks.lease) this.pump();
    };
    // Ordinary background delivery must remain synchronous, before pump() reports idle.
    const lease = hooks.lease;
    if (!lease) return deliver();
    // Keep queued/running on disk until the ledger acknowledges the exact tool result.
    this.finalizing.set(entry, Promise.resolve().then(() => lease.finish(result.status, result.outcome.text)).then(
      publish => deliver(result, !publish),
      (error) => deliver(this.result(task, `could not finalize worker: ${error}`, usage, "", "")),
    ));
  }

  private result(task: Task, cause: string | undefined, usage: Usage, text: string, stderr: string) {
    let status: "done" | "cancelled" | "failed" = !cause ? "done" : cause === CANCELLED ? "cancelled" : "failed";
    const tail = stderr.trimEnd().split("\n").slice(-40).join("\n");
    let full = !cause ? text : [
      `Subagent ${task.name} ${status === "cancelled" ? "was cancelled" : `failed: ${cause}`}.`,
      text && `Its last message:\n${text}`,
      tail && `stderr (last 40 lines):\n${tail}`,
    ].filter(Boolean).join("\n\n");
    const limits = { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES };
    let cut = truncateHead(full, limits);
    let resultFile = join(task.dir, "result.md");
    try {
      writeFileSync(resultFile, full + "\n");
      // A continuation can finish before an earlier delivery is read.
      if (task.meta.owner && cut.truncated) {
        const snapshot = join(task.dir, `${randomUUID()}-result.md`);
        writeFileSync(snapshot, full + "\n", { flag: "wx" });
        resultFile = snapshot;
      }
    } catch (error) {
      status = "failed";
      cause = `could not save worker result: ${error}`;
      full = `Subagent ${task.name} failed: ${cause}.\n\n${full}`;
      cut = truncateHead(full, limits);
    }
    const body = cut.truncated ? `${cut.content}\n\n[Truncated to ${cut.outputLines} of ${cut.totalLines} lines. Full result: ${resultFile}]` : full;
    const outcome: Outcome = {
      ok: !cause,
      usage,
      text: `[subagent ${describe(task.meta)} · ${status} · ${usage.totalTokens} tokens · $${usage.cost.total.toFixed(4)}]\n${body}`,
      details: { name: task.name, ...selectionDetails(task.meta), status, cause, usage, sessionDir: join(task.dir, "session"), sessionId: task.meta.sessionId, resultFile },
    };
    return { status, outcome };
  }

  private setStatus(task: Task, status: Status): void {
    task.meta.status = status;
    this.save(task);
  }

  private save(task: Task): void {
    const file = join(task.dir, "meta.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(task.meta, null, 2) + "\n", { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
}
