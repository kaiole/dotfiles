import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Directive } from "./conversation.ts";
import { canClose, nextBatch, observe, pendingWork, settle, stoppedEarly, unresolved } from "./mail.ts";
import { claim, dispatch, location, reconcile, recordPane, release, reserve, type Launch } from "./runtime.ts";
import { check, paneOf, Store, type Assignment } from "./store.ts";
import { alive, focus, here, launch, processIdentity, type Pane } from "./tmux.ts";
import { actionKey, automatic, busy, checkAction, coordinator, held, interrupt, root, scope, touch, type Outcome } from "./work.ts";

export const database = (dir: string) => join(dir, "threads.db");
const positive = (n: unknown, fallback: number) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : fallback;

// The only participant in this Pi process. All session-bound handles die with
// this instance on shutdown, including reload and session replacement.
export class Member {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  db: Store;
  id: string;
  token: string;
  pane?: Pane;
  capacity: number;
  limit: number;
  workers = false;
  dialog = false;
  compacting = false;
  editing = false;
  closed = false;
  stage?: Outcome;
  handoff?: { summary: string; next: string };
  private agentDir: string;
  private version?: string;
  private submitting = false;
  private shellLeaf?: string | null;
  private drain = false;
  private retryStop = false;
  private success = false;
  private queued = 0;
  private closeJob?: string;
  private status?: string;
  private warning?: string;
  private sweep = 0;
  private timer: NodeJS.Timeout;
  private off: (() => void)[];

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, db: Store, agentDir: string, launchToken?: string) {
    this.agentDir = agentDir;
    this.pi = pi;
    this.ctx = ctx;
    this.db = db;
    const sm = ctx.sessionManager;
    this.id = sm.getSessionId();
    this.token = launchToken || randomUUID();
    this.pane = here();
    const birth = processIdentity(process.pid);
    const file = sm.getSessionFile();
    check(ctx.mode === "tui" && birth && file, "Threads need interactive Pi and a saved session. Use /immortalize in qpi.");
    const settings = (pi.getSettings() as { threads?: { capacity?: number; global?: number } }).threads;
    this.capacity = positive(settings?.capacity, 3);
    this.limit = positive(settings?.global, 0);
    if (!launchToken) reconcile(db, this.id);
    const session = { id: this.id, file, name: sm.getSessionName() ?? "Coordinator", ...location(ctx.cwd) };
    db.write(() => {
      claim(db, session, { token: this.token, pid: process.pid, birth, pane: this.pane }, !!launchToken);
      const job = db.current(this.id);
      const branch = sm.getBranch();
      if (job) observe(db, job, branch);
      else {
        const anchor = db.thread(this.id)?.anchor;
        if (anchor) db.run("UPDATE threads SET diverged=? WHERE id=?", Number(!branch.some(e => e.id === anchor)), this.id);
      }
    });
    if (launchToken && !sm.getSessionName()) pi.setSessionName(db.thread(this.id)!.name);
    // Install the more expensive boundary and projection hooks only for
    // participating sessions. Avoid persisting stale authorization in prompts.
    this.off = [
      pi.on("agent_before_settle", (event, current) => this.boundary(event, current)),
      pi.on("context_with_system", ({ messages }) => {
        const job = this.current();
        if (!job || job.state === "queued" || job.state === "planned") return;
        const [head, ...rest] = messages;
        if (head?.role !== "system") return;
        const text = scope(db, job);
        return { messages: [{ ...head, sections: { ...head.sections, threads: text } }, ...rest] };
      }),
      ctx.ui.onTerminalInput(data => {
        // Ignore focus reports and mouse navigation. Be conservative about
        // unsubmitted input, including native Pi menus outside ui_prompt_*.
        if (!/^\x1b(?:\[[IO]|\[<\d+;\d+;\d+[Mm])$/.test(data)) this.editing = true;
      }),
    ];
    this.timer = setInterval(() => this.tick(), 800);
    this.timer.unref();
  }

  current() { return this.db.current(this.id); }

  write<T>(fn: (db: Store) => T): T {
    check(!this.closed, "Thread session closed");
    return this.db.write(() => { this.db.owner(this.id, this.token); return fn(this.db); });
  }

  get assigned() { return this.version !== undefined; }

  private validate(job: Assignment, version: string | undefined) {
    check(!this.retryStop && stamp(job) === version && (job.state === "running" || job.wait === "user") &&
      job.wait !== "parent" && !this.db.thread(this.id)?.diverged,
      "Thread scope changed or execution stopped. Inspect /threads before resuming.");
  }

  action<T>(fn: (db: Store, job: Assignment) => T, directive?: Directive): T {
    // A rejected first brief rolls back the provisional root, including
    // this turn's binding. The model can then correct its arguments.
    let version = this.version;
    const result = this.write(db => {
      let job = this.current();
      if (!job && directive && !this.assigned) {
        check(this.pane, "Start the coordinator in tmux");
        check(!this.ctx.hasPendingMessages(), "Wait for queued input before reviewing the assignment. Nothing started.");
        check(!this.workers, "Finish existing headless workers before starting coordination");
        job = root(db, this.id, directive.text, directive.source, this.capacity);
        busy(db, job);
        job = db.job(job.id);
        version = stamp(job);
      }
      check(job, "No current assignment or interactive directive. Use /threads scope to set one.");
      this.validate(job, version);
      observe(db, job, this.ctx.sessionManager.getBranch());
      this.validate(db.job(job.id), version);
      const leaf = this.ctx.sessionManager.getLeafId();
      db.run("UPDATE threads SET anchor=? WHERE id=?", leaf, this.id);
      return fn(db, job);
    });
    this.version = version;
    return result;
  }

  beforeTool(name: string, input: Record<string, unknown>) {
    this.clear();
    // A cancelled assignment disappears from current(). Its in-flight turn
    // is still bound and must not fall through to ordinary Pi tool execution.
    if (!this.assigned && !this.current()) return;
    return this.action((db, job) => {
      const blocked = checkAction(db, job, actionKey(name, input));
      if (blocked) return blocked;
      if (name === "subagent" || name === "subagent_continue") {
        // Only foreground delegate work receives the run's abort signal.
        if (input.background) return "Run headless workers in the foreground during assignments, or use a child thread.";
        const field = name === "subagent" ? "task" : "message";
        if (job.localScope) return "Local scope override: do not transfer sensitive work to a static headless worker.";
        input[field] = `${scope(db, job, false)}\nHeadless worker: keep all stricter limits. No exceptions or approvals transfer. Stop if blocked.\n\n${input[field]}`;
      }
    });
  }

  clear() { this.stage = this.handoff = undefined; }

  human(kind: "prompt" | "queued" | "shell") {
    if (kind === "prompt") this.submitting = true;
    if (kind === "shell") this.shellLeaf = this.ctx.sessionManager.getLeafId();
    this.clear();
    this.closeJob = undefined;
    this.write(db => {
      const job = this.current();
      if (job) touch(db, job, "User intervened directly. Conversation remains private; check scope before follow-up.");
    });
  }

  begin() {
    this.submitting = this.drain = false;
    this.success = false;
    this.queued = 0;
    this.closeJob = undefined;
    this.write(db => {
      const job = this.current();
      // Retries are part of the original run. Never give an already-issued
      // request a new assignment or scope after a control change.
      if (job) this.version ??= stamp(job);
      if (job && (job.state === "waiting" || job.state === "running") && this.version === stamp(job)) busy(db, job);
      else db.run("UPDATE runtimes SET busy=1 WHERE thread=?", this.id);
    });
  }

  private boundary(event: AgentBeforeSettleEvent, ctx: ExtensionContext) {
    const job = this.current();
    if (!job || stamp(job) !== this.version || job.state === "interrupted") {
      if (this.assigned) this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      return;
    }
    const last = event.context.contextMessages.findLast(m => m.role === "assistant");
    this.success = event.outcome === "completed" && (last?.stopReason === "stop" || last?.stopReason === "toolUse") &&
      !ctx.signal?.aborted && !ctx.hasPendingMessages() && !event.context.pendingMessages.length;
    if (!this.success || job.state === "planned" || job.state === "queued") return;
    this.write(db => observe(db, job, ctx.sessionManager.getBranch()));
    const refresh = this.handoff;
    this.handoff = undefined;
    if (refresh && !this.workers && !held(this.db, job) && !event.continue && !this.dialog && !ctx.ui.getEditorText() &&
        !event.entries.some(e => e.type === "compaction" || e.type === "context_edit")) {
      const reports = unresolved(this.db, job);
      const summary = reports ? `${refresh.summary}\n\nUnresolved inbox at refresh:\n${reports}` : refresh.summary;
      // Put proposed messages *after* the cut: they must still reach the model.
      return {
        entries: [
          { type: "compaction" as const, summary, firstKeptEntryId: null, details: { thread: this.id } },
          ...event.entries,
          { type: "custom_message" as const, customType: "thread-next", display: true,
            content: `Continue this assignment (agent handoff, not approval): ${refresh.next}` },
        ],
        continue: true,
      };
    }
    if (refresh) ctx.ui.notify("Thread refresh deferred; input or other work pending", "warning");
    const waiting = pendingWork(this.db, job) || job.wait === "parent";
    const fault = !!stoppedEarly(this.db, job) || (!waiting && !!job.parent && (!this.stage || !!this.stage.failed));
    this.pi.events.emit("threads:activity", { quiet: !fault && (waiting || !!coordinator(job)), fault });
  }

  settled(aborted: boolean) {
    // Pi catches extension errors. If the DB is busy here, retry the stop
    // from idle; don't leave a phantom worker or publish an uncertain result.
    this.retryStop = true;
    const job = this.write(db => {
      const current = this.current();
      if (!this.workers) {
        db.run("UPDATE runtimes SET busy=0 WHERE thread=?", this.id);
        db.run("UPDATE assignments SET slot=0 WHERE thread=? AND state IN ('interrupted','cancelled')", this.id);
      }
      if (!current || current.state === "interrupted" || current.state === "planned" || current.state === "queued") return;
      if (!aborted) observe(db, current, this.ctx.sessionManager.getBranch());
      const live = db.job(current.id);
      if (aborted || !this.success || stamp(live) !== this.version) {
        interrupt(db, live, aborted ? "Stopped locally" : "Turn failed or scope changed");
      } else if (!this.workers) {
        db.run("UPDATE threads SET anchor=? WHERE id=?", this.ctx.sessionManager.getLeafId(), this.id);
        settle(db, live, this.stage);
      }
      return db.job(current.id);
    });
    this.retryStop = false;
    this.drain = this.workers;
    this.clear();
    if (!this.drain) this.version = undefined;
    if (job?.state === "completed" && job.parent) this.closeJob = job.id;
    if (job?.state === "interrupted") this.ctx.ui.notify(`${job.outcome}. Inspect /threads before resuming.`, "warning");
  }

  warn(message: string, alert: "error" | "attention" = "error") {
    if (this.warning === message || this.closed) return;
    this.warning = message;
    this.ctx.ui.notify(`Threads: ${message}`, "warning");
    this.pi.events.emit("threads:activity", { alert });
  }

  private launch(spec: Launch) {
    try {
      check(this.pane, "No tmux session");
      const pane = launch(this.pane, { ...spec, agentDir: this.agentDir });
      this.db.write(() => recordPane(this.db, spec, pane));
      return pane;
    } catch (error) {
      this.db.write(() => {
        const runtime = this.db.runtime(spec.id);
        if (runtime?.token === spec.token && !runtime.pid) release(this.db, runtime, String(error));
      });
      throw error;
    }
  }

  open(thread: string) {
    check(this.pane, "Open threads from tmux");
    reconcile(this.db, thread);
    const runtime = this.db.runtime(thread);
    const pane = runtime ? paneOf(runtime) : this.launch(this.write(db => reserve(db, db.thread(thread)!, false)));
    check(pane, "No registered tmux pane");
    focus(pane);
  }

  private safe() {
    if (this.shellLeaf !== undefined) {
      // Pi's isIdle() excludes user ! commands. Their completion is an
      // append, not an extension message event.
      const branch = this.ctx.sessionManager.getBranch();
      const index = this.shellLeaf === null ? -1 : branch.findIndex(e => e.id === this.shellLeaf);
      if (!branch.slice(index + 1).some(e => e.type === "message" && e.message.role === "bashExecution")) return false;
      this.shellLeaf = undefined;
    }
    return !this.submitting && !this.dialog && !this.compacting && !this.workers && this.ctx.isIdle() &&
      !this.ctx.hasPendingMessages() && !this.ctx.ui.getEditorText();
  }

  private tick() {
    if (this.closed) return;
    const { db, ctx } = this;
    try {
      const runtime = db.owner(this.id, this.token);
      if ((this.retryStop || this.drain) && this.safe()) {
        // A cancelled final delegate worker delivers no new model turn.
        this.settled(true);
        this.warn("Settlement or worker delivery interrupted; inspect /threads");
        return;
      }
      if (this.closeJob && !this.editing && this.safe() && this.pane && alive(this.pane)) {
        const close = this.write(db => {
          if (!canClose(db, db.job(this.closeJob!), this.token)) return false;
          db.run("UPDATE runtimes SET closing=1 WHERE thread=?", this.id);
          return true;
        });
        this.closeJob = undefined;
        if (close) { clearInterval(this.timer); ctx.shutdown(); return; }
      }
      const job = this.current();
      if (this.version && (!job || this.version !== stamp(job)) && !ctx.isIdle()) ctx.abort();
      if (this.queued && Date.now() - this.queued > 15_000 && ctx.isIdle()) {
        this.queued = 0;
        this.settled(true);
        this.warn("Pi did not start the queued turn; inspect /threads");
        return;
      }
      if (job && Date.now() > this.sweep) {
        this.sweep = Date.now() + 4000;
        reconcile(db);
      }
      this.footer(job);
      if (!job || held(db, job) || db.thread(this.id)?.diverged) return;
      if (runtime.busy || !this.safe()) return;
      const pending = db.pending(job.id);
      if (pending.some(m => !m.receipt && automatic(m))) {
        const batch = this.write(db => nextBatch(db, db.job(job.id), this.limit));
        if (batch) {
          this.version = stamp(job);
          this.queued = Date.now();
          this.pi.sendMessage(batch, { triggerTurn: true, deliverAs: "followUp" });
          return;
        }
      }
      if (db.children(job.id).some(j => j.state === "queued" && !j.attempt)) {
        if (!this.pane) return this.warn("Reopen the coordinator in tmux to dispatch queued work", "attention");
        const spec = this.write(db => dispatch(db, db.job(job.id), this.limit));
        if (spec) this.launch(spec);
      }
    } catch (error) { this.warn(String(error)); }
  }

  private footer(job?: Assignment) {
    let text: string | undefined;
    if (job) {
      const children = this.db.children(job.id);
      const stalled = children.find(child => this.db.runtime(child.thread)?.stalled);
      if (stalled) this.warn(`${stalled.id} starting; check project trust with /threads open ${stalled.id}`, "attention");
      const active = children.filter(child => child.slot).length;
      const pending = this.db.pending(job.id).length;
      const state = job.state === "interrupted" ? "interrupted" : held(this.db, job) ? "paused" : job.wait || job.state;
      text = `threads ${state}${children.length ? ` ${active}/${children.length}` : ""}${pending ? ` · ${pending} new` : ""}`;
    }
    if (this.status !== text) this.ctx.ui.setStatus("threads", this.status = text);
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const off of this.off) off();
    this.ctx.ui.setStatus("threads", undefined);
    try {
      this.db.write(() => {
        const runtime = this.db.runtime(this.id);
        if (runtime?.token === this.token) release(this.db, runtime, "Closed while executing");
      });
    } finally { this.db.close(); }
  }
}

function stamp(job: Assignment) { return `${job.id}:${job.revision}`; }
