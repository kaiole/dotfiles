import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, SessionEntry, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { Selection } from "../delegate/src/selection.ts";
import type { WorkerLink } from "../workers.ts";
import { nestedCounts } from "./ui.ts";
import { Workers } from "./workers.ts";
import type { Directive } from "./conversation.ts";
import { BriefSelection, restoreFields, type Restore } from "./brief-selection.ts";
import { admit, canClose, delivery, nextBatch, observe, pendingWork, probeParent, projectMail, projectTree, routingProblem, runningBatch, settle, stoppedEarly, unresolved } from "./mail.ts";
import { location } from "./checkout.ts";
import { claim, dispatch, ready, reconcile, recordPane, release, reserve, type Launch } from "./runtime.ts";
import { check, ledgerBusy, paneOf, retryBusy, Store, verifyFile, type Assignment } from "./store.ts";
import { canAutoClose, focus, here, launch, processIdentity, type Pane } from "./tmux.ts";
import { actionKey, automatic, busy, checkAction, coordinator, draining, held, humanStop, interrupt, parked, room, root, scope, touch, tryBusy, type Outcome } from "./work.ts";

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
  workerLimit: number;
  // Only uncoordinated headless work blocks the whole session. Managed
  // workers use the ledger, so an idle owner can receive mail and reply.
  standaloneWorkers = false;
  private pool: Workers;
  link?: WorkerLink;
  dialog = false;
  compacting = false;
  editing = false;
  closed = false;
  stage?: Outcome;
  handoff?: { summary: string; next: string };
  readonly agentDir: string;
  private version?: string;
  private submitting = 0;
  private delayed?: { version?: string };
  private refused?: "prompt" | "turn";
  private shellLeaf?: string | null;
  private drain = false;
  private retryStop = false;
  private internalAbort = false;
  private localStop = false;
  private settling = false;
  private failure?: string;
  private success = false;
  // Recovery can remove the last attempt from projected context.
  private lastStop?: string;
  private retryEscape?: (data: string) => boolean;
  private queued = 0;
  private restoring?: Restore;
  private selection?: BriefSelection;
  private launching?: Promise<Pane>;
  private status?: string;
  private warning?: { message: string; child?: string };
  private sweep = 0;
  private timer: NodeJS.Timeout;
  private off: (() => void)[];

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, db: Store, agentDir: string, launchToken?: string, args: string[] = []) {
    this.agentDir = agentDir;
    this.pi = pi;
    this.ctx = ctx;
    this.db = db;
    const sm = ctx.sessionManager;
    this.id = sm.getSessionId();
    // A fork may include entries from several ancestors. Match globally
    // unique worker/message IDs across those sessions, never their authority.
    const history = sm.getHeader()?.parentSession ? null : this.id;
    // Reload keeps Pi's frozen request but loses our proof of its revision.
    let cached: string | null | undefined;
    this.token = launchToken || randomUUID();
    this.pool = new Workers(db, this.id, this.token, message => {
      if (this.assigned) this.failure = message;
      this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      this.warn(message);
    });
    this.pane = here();
    const birth = processIdentity(process.pid);
    const file = sm.getSessionFile();
    check(ctx.mode === "tui" && birth && file, "Threads need interactive Pi and a saved session. Use /immortalize in qpi.");
    const settings = (pi.getSettings() as { threads?: { capacity?: number; global?: number; workers?: number } }).threads;
    this.capacity = positive(settings?.capacity, 3);
    this.limit = positive(settings?.global, 0);
    this.workerLimit = positive(settings?.workers, 32);
    if (!launchToken) reconcile(db, this.id);
    const session = { id: this.id, file, name: sm.getSessionName() ?? "Coordinator", ...location(ctx.cwd) };
    const branch = sm.getBranch();
    const threadName = db.write(() => {
      claim(db, session, { token: this.token, pid: process.pid, birth, pane: this.pane }, !!launchToken);
      const job = db.current(this.id);
      // An idle or planned session opened manually can be reused later.
      // Opening the window alone doesn't authorize a startup fallback.
      if (db.thread(this.id)!.saved) this.restoring = restoreFields(ctx, args);
      if (job) observe(db, job, branch);
      else {
        const anchor = db.thread(this.id)?.anchor;
        if (anchor) db.run("UPDATE threads SET diverged=? WHERE id=?", Number(!branch.some(e => e.id === anchor)), this.id);
      }
      return db.thread(this.id)!.name;
    });
    if (launchToken && !sm.getSessionName()) pi.setSessionName(threadName);
    // Install the more expensive boundary and projection hooks only for
    // participating sessions. Avoid persisting stale authorization in prompts.
    this.off = [
      // An intentional switch replaces the value saved at shutdown. Pi
      // can also announce the startup fallback itself as a restore.
      pi.on("model_select", ({ source }, current) => {
        if (source !== "restore" && !this.queued) this.restoring = undefined;
        if (!current.isIdle()) this.guardRouter(current);
      }),
      pi.on("turn_start", (_, current) => this.guardRouter(current)),
      pi.on("thinking_level_select", () => {
        if (!this.queued && this.restoring) this.restoring.thinking = false;
      }),
      // Aborting in agent_start still appends the attempted prompt. Replace it
      // before persistence so a future mail wake can't execute a refused turn.
      pi.on("message_end", ({ message }) => {
        if (this.refused && message.role === "user") {
          return { message: { role: message.role, timestamp: message.timestamp, content: "[Input rejected: turn not admitted. No instruction.]" } };
        }
      }),
      pi.on("turn_end", (event, current) => this.guard(() => this.boundary(event, current), current.signal)),
      pi.on("agent_before_settle", (event, current) => this.guard(() => this.boundary(event, current), current.signal)),
      pi.on("context_with_system", async ({ messages }, current) => {
        try {
          const { text, projected } = await this.guard(() => ({
            text: this.instructions(current), projected: projectMail(this.db, history, messages),
          }), current.signal);
          cached = this.version ?? null;
          if (!text) return projected === messages ? undefined : { messages: projected };
          const [head, ...rest] = projected;
          // Legacy sessions can have their first prompt patch after the conversation.
          if (head?.role !== "system") {
            return { messages: [{ role: "system" as const, timestamp: 0, content: "", sections: { threads: text } }, ...projected] };
          }
          return { messages: [{ ...head, sections: { ...head.sections, threads: text } }, ...rest] };
        } catch (error) {
          // Pi reports hook errors but otherwise proceeds with the unscoped request.
          this.abort(current);
          this.warn(`Cannot load thread scope: ${error}`);
        }
      }),
      // A cache refresh replays a frozen request without context hooks.
      pi.on("cache_warming_decision", () => {
        if (!history || cached === undefined) return { action: "stop" };
        if (cached === null) return;
        try {
          const job = this.current();
          if (job && stamp(job) === cached) return;
        } catch { /* can't confirm the captured revision */ }
        return { action: "stop" };
      }),
      pi.on("session_before_compact", async ({ preparation, signal, willRetry }) => {
        this.compacting = true;
        // Escape during overflow/length recovery aborts the compactor,
        // not the agent. A failed summary or our own veto is not a stop.
        if (willRetry) {
          const stopped = () => this.stopRecovery();
          if (signal.aborted) stopped();
          else signal.addEventListener("abort", stopped, { once: true });
        }
        try {
          await this.guard(() => {
            // Pi can auto-compact *before* before_agent_start. Never send
            // history to a fallback or the previous assignment's model.
            if (this.queued) {
              const job = this.current();
              check(job && this.version === stamp(job), "Assignment changed before compaction");
              if (this.selection || !job.admitted) this.checkSelection(this.ctx);
            }
            const unsafe = routingProblem(this.db, this.ctx);
            if (unsafe) throw new Error(unsafe);
            preparation.messagesToSummarize = projectMail(this.db, history, preparation.messagesToSummarize, true);
            preparation.turnPrefixMessages = projectMail(this.db, history, preparation.turnPrefixMessages, true);
          }, signal);
        } catch (error) {
          this.compacting = false;
          this.warn(`Deferred compaction: ${error}`, "attention");
          return { cancel: true };
        }
      }),
      // Navigation can take a long time or be cancelled after this hook
      // (e.g. during summarization). Fence dispatch and reuse *before* Pi
      // moves its leaf, not in a best-effort handler after the fact.
      pi.on("session_before_tree", async ({ preparation, signal }) => {
        this.clear();
        try {
          const interrupted = await retryBusy(() => this.write(db => {
            const job = this.current();
            db.run("UPDATE threads SET diverged=1 WHERE id=?", this.id);
            if (job) interrupt(db, job, "Tree navigation; inspect the coordinated branch");
            return !!job;
          }), signal);
          if (preparation.userWantsSummary) {
            await this.guard(() => {
              const unsafe = routingProblem(this.db, this.ctx);
              if (unsafe) throw new Error(unsafe);
              projectTree(this.db, history, preparation.entriesToSummarize);
            }, signal);
          }
          if (interrupted) this.warn("Tree navigation paused coordination. Return to the coordinated branch and use /threads resume .");
        } catch (error) {
          this.warn(`Cancelled tree navigation: ${error}`);
          return { cancel: true };
        }
      }),
      pi.on("session_tree", async (_event, current) => {
        const branch = current.sessionManager.getBranch();
        await retryBusy(() => this.write(db => {
          if (this.current()) return; // active assignments require explicit recovery
          const anchor = db.thread(this.id)?.anchor;
          const missing = !!anchor && !branch.some(e => e.id === anchor);
          db.run("UPDATE threads SET diverged=? WHERE id=?", Number(missing), this.id);
        }));
      }),
      ctx.ui.onTerminalInput(data => {
        if (!this.dialog && !this.compacting && this.retryEscape?.(data)) this.stopRecovery();
        // Ignore focus reports and mouse navigation. Be conservative about
        // unsubmitted input, including native Pi menus outside ui_prompt_*.
        if (!/^\x1b(?:\[[IO]|\[<\d+;\d+;\d+[Mm])$/.test(data)) this.editing = true;
      }),
    ];
    this.timer = setInterval(() => this.tick(), 800);
    this.timer.unref();
  }

  attemptEnded(reason?: string, retryEscape?: (data: string) => boolean) {
    this.lastStop = reason;
    this.retryEscape = retryEscape;
  }

  // Cancelling only the recovery timer/compactor lets Pi drain follow-ups
  // in a new agent_start before settlement. Abort the run as well so the
  // TUI restores queued input to the editor instead of executing it.
  private stopRecovery() {
    if (this.internalAbort || !this.assigned || this.localStop) return;
    this.localStop = true;
    this.ctx.abort();
  }

  abort(ctx: ExtensionContext) {
    // Don't relabel an already pending Escape as our own internal abort.
    if (!ctx.signal?.aborted) this.internalAbort = true;
    ctx.abort();
  }

  // Last resort for a mid-run /model switch or a continuation without
  // input preflight. Even an aborted turn calls the router before context
  // hooks. Remove only the unsafe route in this runtime until reload.
  private guardRouter(ctx: ExtensionContext) {
    const router = ctx.model;
    if (router?.api !== "pi-virtual") return;
    let problem;
    try { problem = routingProblem(this.db, ctx); }
    catch (error) { problem = `Cannot verify thread history: ${error}`; }
    if (!problem) return;
    this.failure = problem;
    this.pi.unregisterVirtualModel(router.provider, router.id);
    this.abort(ctx);
    this.warn(`${problem}. Router disabled in this Pi until reload.`);
  }

  private checkSelection(ctx: ExtensionContext) {
    check(!this.failure && this.selection?.matches(ctx), "Thread selection changed before the first request");
  }

  // A reused Pi may already be open. Apply overrides once, as Pi starts the
  // first brief, not on process launch or on subsequent turns after /model.
  async prepareBrief(apply: (selection: Selection) => Promise<void>) {
    if (!this.queued) return;
    try {
      const job = await this.guard(() => this.current(), this.ctx.signal);
      if (!job || job.admitted) return;
      this.validate(job, this.version);
      check(this.selection, "Missing first delivery selection");
      await this.selection.apply(this.ctx, apply);
    } catch (error) {
      // Throwing from before_agent_start alone would let Pi continue.
      this.failure = `Thread model selection failed: ${error}`;
      this.abort(this.ctx);
      this.warn(this.failure);
    }
  }

  private instructions(current: ExtensionContext) {
    const db = this.db;
    const job = this.current();
    // A control can win after enqueue but before Pi requests context.
    check(!this.refused && (!this.version || (job && this.version === stamp(job))), "Assignment changed before request");
    if (!job) return;
    check(job.wait !== "user", "Checkout not reacquired after user dialog");
    if (!job.admitted && job.state !== "running") return;
    if (this.selection || !job.admitted) this.checkSelection(current);
    const branch = !job.admitted || db.pending(job.id).some(m => !m.receipt && automatic(m))
      ? current.sessionManager.getBranch() : undefined;
    if (branch) {
      // Record delivery before a potentially long request. Don't leave a
      // projected batch marked unread until the next tool.
      const parent = job.admitted ? null : probeParent(db, job);
      this.write(db => {
        const live = db.job(job.id);
        this.validate(live, this.version);
        if (!live.admitted) admit(db, live, branch, parent);
        observe(db, live, branch);
      });
      this.selection = undefined; // admission committed: never roll back or reapply this selection
      this.validate(db.job(job.id), this.version);
    }
    this.restoring = undefined; // a refused prompt must not confirm a fallback
    const pending = pendingWork(db, job, branch);
    const interrupted = db.children(job.id).filter(c => c.state === "interrupted");
    // Keep integration guidance through the last report, even after all
    // children settle. A specialist or handoff alone doesn't need it.
    const coordinating = db.get(`SELECT 1 FROM assignments WHERE parent=?
      UNION ALL SELECT 1 FROM workers WHERE assignment=? LIMIT 1`, job.id, job.id);
    return [
      scope(db, job),
      coordinating && "Own integration decisions and acceptance for your assignment. Inspect decisive evidence, " +
        "resolve disagreements and close gaps. Make small fixes as needed rather than redoing delegated work.",
      db.working(job.id) && "Headless workers still outstanding. Results arrive as thread mail.",
      pending && "Children, workers or mail still pending. Do not announce completion. Answer blockers and resolve unpaused tentative plans. " +
        "End your turn to wait; don't poll.",
      interrupted.length && recoveryNotice(db, interrupted),
    ].filter(Boolean).join("\n");
  }

  current() { return this.db.current(this.id); }

  write<T>(fn: (db: Store) => T): T {
    check(!this.closed, "Thread session closed");
    return this.db.write(() => { this.db.owner(this.id, this.token); return fn(this.db); });
  }

  // Only retry synchronous preflights / decisions, never the tool they guard.
  async guard<T>(fn: () => T, signal?: AbortSignal) {
    try { return await retryBusy(fn, signal); }
    catch (error) {
      if (ledgerBusy(error)) this.failure = `Thread ledger remained busy: ${error}`;
      throw error;
    }
  }

  decide<T>(fn: (db: Store, job: Assignment) => T, directive?: Directive) {
    return this.guard(() => this.action(fn, directive), this.ctx.signal);
  }

  get assigned() { return this.version !== undefined; }

  // The runner resolves this at execute time, after preflight of any
  // parallel calls. Never downgrade a stopped turn to standalone delegation.
  binding() {
    const job = this.current();
    if (!job && !this.assigned) return;
    check(job && !this.closed, "Worker assignment ended");
    this.validate(job, this.version);
    return this.pool.binding(job);
  }

  get unboundWork() {
    return this.standaloneWorkers || !!this.link?.pending() || this.db.occupied(this.id);
  }

  private validate(job: Assignment, version: string | undefined) {
    check(!this.refused && !this.retryStop && stamp(job) === version && job.state === "running" &&
      job.wait !== "parent" && !this.db.thread(this.id)?.diverged,
      "Thread scope changed or execution stopped. Inspect /threads before resuming.");
  }

  // Only the dialog itself may try to leave wait=user. If acquisition
  // fails Pi can continue after the tool error; no other tool may use the
  // released checkout, including another tool in the same batch.
  answer(fn: (db: Store, job: Assignment) => void) {
    return this.guard(() => this.action(fn, undefined, true), this.ctx.signal);
  }

  action<T>(fn: (db: Store, job: Assignment) => T, directive?: Directive, answering = false): T {
    // A rejected first brief rolls back the provisional root, including
    // this turn's binding. The model can then correct its arguments.
    // Pi may copy a very large transcript. Never do that with BEGIN IMMEDIATE held.
    const branch = this.ctx.sessionManager.getBranch();
    const leaf = this.ctx.sessionManager.getLeafId();
    // No scheduler sweeps for an ordinary session yet. Reap dead foreign
    // writers before admission, outside the transaction that creates the root.
    if (directive && !this.assigned && !this.current()) reconcile(this.db);
    let version = this.version;
    const result = this.write(db => {
      let job = this.current();
      if (!job && directive && !this.assigned) {
        check(this.pane, "Start the coordinator in tmux");
        check(!this.ctx.hasPendingMessages(), "Wait for queued input before reviewing the assignment. Nothing started.");
        check(!this.unboundWork, "Finish existing headless workers and receive their results before starting coordination");
        job = root(db, this.id, directive.text, directive.source, this.capacity, this.workerLimit);
        busy(db, job);
        job = db.job(job.id);
        version = stamp(job);
      }
      check(job, "No current assignment or interactive directive. Use /threads scope to set one.");
      if (answering) {
        check(job.wait === "user", "User dialog expired");
        busy(db, job);
        job = db.job(job.id);
      }
      this.validate(job, version);
      check(job.admitted, "First brief not received");
      observe(db, job, branch);
      this.validate(db.job(job.id), version);
      db.anchor(this.id, leaf);
      return fn(db, job);
    });
    this.version = version;
    return result;
  }

  beforeTool(name: string, input: Record<string, unknown>, parentToolCallId?: string) {
    this.clear();
    // A cancelled assignment disappears from current(). Its in-flight turn
    // is still bound and must not fall through to ordinary Pi tool execution.
    if (!this.assigned && !this.current()) return;
    const key = actionKey(name, input);
    let task: { field: string; text: string } | undefined;
    const denial = this.action((db, job) => {
      const blocked = checkAction(db, job, key);
      if (blocked) return blocked;
      if (name === "subagent" || name === "subagent_continue") {
        if (held(db, job) || draining(db, job)) return "Starts paused; do not launch headless workers until resumed.";
        // Only a top-level tool result carries the lease ID through the transcript.
        if (parentToolCallId && !input.background) return "Call foreground workers directly so their results remain scoped.";
        const field = name === "subagent" ? "task" : "message";
        if (job.localScope) return "Local scope override: do not transfer sensitive work to a static headless worker.";
        task = { field, text: `${scope(db, job, false)}\nHeadless worker: keep all stricter limits. No exceptions or approvals transfer. Stop if blocked.\n\n${input[field]}` };
      }
    });
    if (task) input[task.field] = task.text;
    return denial;
  }

  clear() { this.stage = this.handoff = undefined; }

  // Capture the binding before trying to acquire the writer. A cancelled
  // assignment must never turn a delayed prompt into an ordinary Pi run.
  private bindTurn() {
    if (this.assigned) return;
    try {
      const expected = this.current();
      if (expected) this.version = stamp(expected);
    } catch (error) {
      // Even the initial read can fail under an exclusive lock. There is
      // no safe assignment to infer from a later generation in that case.
      this.version = "unverified";
      this.failure = `Cannot establish the turn's assignment: ${error}`;
      throw error;
    }
  }

  // Unlike a running tool, refused input produces no settlement. Don't
  // retain a failed preflight's binding or fault for an unrelated turn.
  async input(kind?: "prompt" | "queued" | "shell") {
    check(!this.retryStop, "Previous settlement pending; wait for the ledger");
    try {
      await retryBusy(() => {
        // Pi may persist a virtual fallback as a model_change *before*
        // agent_start, even when checkout admission then rejects the input.
        if (this.restoring && kind !== "shell" && kind !== "queued") {
          const job = this.current();
          if (job?.admitted) {
            const problem = new BriefSelection(this.ctx, this.db, job, this.restoring).restoreProblem(this.ctx);
            if (problem) throw new Error(problem);
          }
        }
        const unsafe = kind !== "shell" && routingProblem(this.db, this.ctx);
        if (unsafe) throw new Error(unsafe);
        if (kind) this.human(kind);
      });
    } catch (error) {
      if (kind === "prompt" && this.submitting) {
        this.submitting = 0;
        this.version = this.failure = undefined;
      }
      throw error;
    }
  }

  human(kind: "prompt" | "queued" | "shell") {
    // Submitted input pins durably below. A remote release must suffice
    // once the editor is empty and no other intervention is in progress.
    this.editing = false;
    if (kind === "prompt") {
      this.submitting = Date.now();
      this.delayed = undefined;
      this.bindTurn();
    }
    if (kind === "shell") this.shellLeaf = this.ctx.sessionManager.getLeafId();
    this.clear();
    this.write(db => {
      const job = this.current();
      if (job) touch(db, job, "User intervened directly. Conversation remains private; check scope before follow-up.");
      else if (db.runtime(this.id)?.auto) db.run("UPDATE threads SET pinned=1 WHERE id=?", this.id);
    });
  }

  // Pi has no extension event when another input hook consumes the
  // prompt or auth fails. Keep a late user turn fenced to its submission
  // even if the idle scheduler has since delivered unrelated mail.
  promptStarting() {
    if (!this.delayed) return;
    this.version = this.delayed.version;
    this.delayed = undefined;
  }

  begin() {
    // Pi still persists a prompt if registration throws (including a
    // moved checkout). Only a successful registration lifts redaction.
    this.refused = "turn";
    check(!this.localStop, "Stopped locally");
    check(!this.retryStop, "Previous settlement pending; wait for the ledger");
    this.bindTurn();
    this.submitting = 0;
    this.drain = false;
    this.success = false;
    this.warning = undefined;
    this.lastStop = this.retryEscape = undefined;
    this.queued = 0;
    this.refused = this.write(db => {
      const job = this.current();
      if (job && (job.state === "waiting" || job.state === "running") && this.version === stamp(job)) {
        if (!tryBusy(db, job)) return db.runtime(this.id)!.busy ? "turn" : "prompt";
      } else db.run("UPDATE runtimes SET busy=1 WHERE thread=?", this.id);
    });
    if (this.refused === "turn") this.failure = "Checkout busy during automatic delivery";
    check(!this.refused, this.failure ?? "Checkout busy with another assignment's worker. Retry your prompt once it stops.");
  }

  private boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) {
    // Get reports into the next request after tools, not just after a long
    // run's final reply. Check again at settlement for arrivals during it.
    const afterTools = event.type === "turn_end";
    if (!this.assigned || (afterTools && (!event.toolResults.length || this.handoff))) return;
    // Pi catches boundary errors. Only a fully checked final stop can
    // succeed; a proposed continuation still needs its own successful turn.
    const stop = afterTools ? event.message.role === "assistant" && event.message.stopReason : this.lastStop;
    if (event.outcome !== "completed" || (stop !== "stop" && stop !== "toolUse") ||
        ctx.signal?.aborted || ctx.hasPendingMessages() || event.context.pendingMessages.length) return;
    if (afterTools) {
      // Avoid a second write transaction on every ordinary tool call.
      const job = this.current();
      if (!job || !this.db.pending(job.id).some(m => !m.receipt && (m.kind === "report" || m.kind === "update" || m.kind === "worker"))) return;
    }
    const deliver = !this.handoff && this.readyForMail();
    const branch = ctx.sessionManager.getBranch();
    const snapshot = this.write(db => {
      const live = this.current();
      if (!live || !live.admitted || stamp(live) !== this.version || live.state === "interrupted") return;
      observe(db, live, branch);
      const observed = db.job(live.id);
      if (observed.state === "interrupted") return;
      return { job: observed, batch: deliver ? runningBatch(db, observed) : undefined };
    });
    if (!snapshot) {
      if (!afterTools) this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      return;
    }
    const { batch } = snapshot;
    if (batch) {
      // Boundary drafts don't fire message_start. A report staged before
      // this delivery no longer covers the full inbox.
      if (this.stage) {
        this.stage = undefined;
        batch.content += "\n\nNew mail invalidated your staged report. Review it and call thread_complete again when ready.";
      }
      return { entries: [...event.entries, { type: "custom_message" as const, ...batch }], continue: true };
    }
    if (!afterTools) return this.beforeSettle(snapshot.job, event, ctx, branch);
  }

  private beforeSettle(job: Assignment, event: AgentBeforeSettleEvent, ctx: ExtensionContext,
    branch: SessionEntry[]) {
    const refresh = this.handoff;
    if (refresh && !this.standaloneWorkers && !this.db.working(job.id) && !held(this.db, job) && !draining(this.db, job) &&
        !event.continue && !this.dialog && !ctx.ui.getEditorText() &&
        !event.entries.some(e => e.type === "compaction" || e.type === "context_edit")) {
      const { reports, workers, ids } = unresolved(this.db, job);
      // The author's summary and next step can quote unsettled answers.
      // Keep both retractable, not just the automatic copies of worker mail.
      const base = ids.length ? "Scoped handoff follows." : refresh.summary;
      const summary = reports ? `${base}\n\nUnresolved inbox at refresh:\n${reports}` : base;
      this.handoff = undefined;
      // Put proposed messages *after* the cut: they must still reach the model.
      return {
        entries: [
          { type: "compaction" as const, summary, firstKeptEntryId: null, details: { thread: this.id } },
          ...workers,
          ...event.entries,
          { type: "custom_message" as const, customType: "thread-next", display: true,
            details: ids.length ? { ids } : undefined,
            content: (ids.length ? refresh.summary + "\n\n" : "") +
              `Continue this assignment (agent handoff, not approval): ${refresh.next}` },
        ],
        continue: true,
      };
    }
    if (refresh) {
      // The terminating tool stopped for a continuation, not a successful
      // finish. Leave the assignment recoverable if we cannot make the cut.
      this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      return;
    }
    // A coordinator may have fixed the work itself but left the interrupted
    // assignments open. Give it one explicit chance to reconcile each incident.
    // Never loop, replay edits, resume a child or infer acceptance from prose.
    const children = this.db.children(job.id);
    if (children.every(c => c.state === "interrupted") && children.some(c => !humanStop(this.db, c)) && !event.continue &&
        !this.db.working(job.id) &&
        !job.wait && !held(this.db, job) && !draining(this.db, job) && this.readyForMail() &&
        !delivery(this.db, job)) {
      const incident = children.map(stamp).sort().join(",");
      if (!branch.some(e => e.type === "custom_message" && e.customType === "thread-unresolved" &&
          e.details === incident)) {
        return {
          entries: [...event.entries, { type: "custom_message" as const, customType: "thread-unresolved",
            details: incident, display: true, content: recoveryNotice(this.db, children) }],
          continue: true,
        };
      }
    }
    const waiting = pendingWork(this.db, job) || parked(this.db, job) || job.wait === "parent";
    const fault = !!stoppedEarly(this.db, job) || (!waiting && !!job.parent && (!this.stage || !!this.stage.failed));
    this.pi.events.emit("threads:activity", { quiet: !fault && (waiting || !!coordinator(job)), fault });
    this.success = !event.continue;
  }

  // Pi awaits settled handlers. Keep the verified boundary and staged report
  // through transient contention; never turn a lost write into a local Escape.
  async finish(aborted: boolean) {
    this.settling = true;
    try {
      try { await this.selection?.rollback(); }
      catch (error) { this.warn(`Cannot restore previous selection: ${error}`); }
      await retryBusy(() => this.settled(aborted));
    } catch (error) {
      this.failure = `Thread settlement failed: ${error}`;
      this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      this.warn(this.failure);
    } finally { this.settling = false; }
  }

  settled(aborted: boolean, failure = this.failure) {
    // Pi reports all aborts alike. Preserve a possible human stop across
    // write failures, independently of the diagnostic or admission state.
    if (aborted && !this.internalAbort) this.localStop = true;
    // Escape in Pi's retry indicator cancels just the backoff. Pi omits
    // the failed response before sleeping; an omitted final error without
    // a new attempt is ambiguous, unlike exhausting the retry budget.
    if (this.retryEscape && !this.internalAbort) {
      const entries = this.ctx.sessionManager.getBranch();
      const last = entries.findLast(e => e.type === "message" && e.message.role === "assistant");
      if (last && entries.some(e => e.type === "context_edit" && e.targetId === last.id && e.replacement === null)) {
        this.localStop = true;
      }
    }
    this.retryEscape = undefined;
    // A pre-aborted agent_start can skip begin() entirely.
    this.queued = this.submitting = 0;
    const refused = this.refused;
    this.refused = undefined;
    if (refused === "prompt") {
      this.internalAbort = this.localStop = false;
      // No turn or checkout was admitted. Don't turn the rejected prompt
      // into a stop request for previously admitted work.
      this.version = undefined;
      return;
    }
    this.retryStop = true;
    const branch = !aborted && !failure ? this.ctx.sessionManager.getBranch() : undefined;
    const leaf = this.ctx.sessionManager.getLeafId();
    const job = this.write(db => {
      const current = this.current();
      if (!this.standaloneWorkers) {
        db.run("UPDATE runtimes SET busy=0 WHERE thread=?", this.id);
        db.run("UPDATE assignments SET slot=0 WHERE thread=? AND state IN ('interrupted','cancelled')", this.id);
      }
      if (!current) return;
      if (this.localStop && (current.state === "interrupted" || current.state === "running" || current.wait === "user")) {
        db.run("UPDATE assignments SET paused=1 WHERE id=?", current.id);
      }
      if (current.state === "interrupted") return;
      if (!current.admitted) {
        if (current.state !== "running") return;
        interrupt(db, current, failure ?? (this.localStop ? "Stopped locally" : "First delivery did not reach the model"));
        return db.job(current.id);
      }
      if (branch) observe(db, current, branch);
      const live = db.job(current.id);
      if (failure || aborted || this.localStop || !this.success || live.wait === "user" || stamp(live) !== this.version) {
        interrupt(db, live, failure ?? (this.localStop ? "Stopped locally" : this.handoff ? "Thread refresh deferred; retry after inspection" : "Turn failed or scope changed"));
      } else if (!this.standaloneWorkers) {
        db.anchor(this.id, leaf);
        settle(db, live, this.stage);
      }
      return db.job(current.id);
    });
    this.pool.check(job);
    this.retryStop = this.localStop = this.internalAbort = false;
    this.failure = undefined;
    this.selection = undefined;
    this.drain = this.standaloneWorkers;
    this.clear();
    if (!this.drain) this.version = undefined;
    if (job?.state === "interrupted") {
      // Pi can discard a boundary proposal or catch a handler failure after
      // a normal assistant stop. Override that stop before Notifi settles.
      if (!aborted) this.pi.events.emit("threads:activity", { quiet: false, fault: true });
      this.ctx.ui.notify(`${job.outcome}. Inspect /threads before resuming.`, "warning");
    }
  }

  warn(message: string, alert: "error" | "attention" = "error", child?: string) {
    if (this.warning?.message === message || this.closed) return;
    this.warning = { message, child };
    this.ctx.ui.notify(`Threads: ${message}`, "warning");
    this.pi.events.emit("threads:activity", { alert });
  }

  private async launch(spec: Launch) {
    try {
      check(this.pane, "No tmux session");
      const pane = launch(this.pane, { ...spec, agentDir: this.agentDir });
      // Never repeat the external launch if recording its identity is delayed.
      await retryBusy(() => this.db.write(() => recordPane(this.db, spec, pane)));
      return pane;
    } catch (error) {
      await retryBusy(() => this.db.write(() => {
        const runtime = this.db.runtime(spec.id);
        if (runtime?.token === spec.token && !runtime.pid) release(this.db, runtime, String(error));
      }));
      throw error;
    }
  }

  async open(thread: string) {
    check(this.pane, "Open threads from tmux");
    reconcile(this.db, thread);
    check(!this.launching, "A thread is starting. Try again shortly.");
    const runtime = this.db.runtime(thread);
    if (runtime) {
      const pane = paneOf(runtime);
      check(pane && !runtime.closing, "No registered tmux pane or thread closing");
      return focus(pane);
    }
    this.launching = this.launch(this.write(db => reserve(db, db.thread(thread)!, false)));
    try { focus(await this.launching); } finally { this.launching = undefined; }
  }

  private safe() { return this.ctx.isIdle() && this.readyForMail(); }

  private readyForMail() { return !this.standaloneWorkers && this.readyForLaunch(); }

  private readyForLaunch() {
    if (this.shellLeaf !== undefined) {
      // Pi's isIdle() excludes user ! commands. Their completion is an
      // append, not an extension message event.
      const branch = this.ctx.sessionManager.getBranch();
      const index = this.shellLeaf === null ? -1 : branch.findIndex(e => e.id === this.shellLeaf);
      if (!branch.slice(index + 1).some(e => e.type === "message" && e.message.role === "bashExecution")) return false;
      this.shellLeaf = undefined;
    }
    return !this.submitting && !this.dialog && !this.compacting &&
      !this.ctx.hasPendingMessages() && !this.ctx.ui.getEditorText();
  }

  private tick() {
    if (this.closed || this.settling) return;
    const { db, ctx } = this;
    try {
      const runtime = db.owner(this.id, this.token);
      this.pool.recover();
      const job = this.current();
      this.pool.check(job);
      if (this.submitting && !runtime.busy && ctx.isIdle() && !this.dialog && Date.now() - this.submitting > 15_000) {
        this.delayed = { version: this.version };
        this.version = undefined;
        this.submitting = 0;
      }
      if (this.retryStop || this.drain) {
        // Releasing a stopped run isn't a new turn. Neither a draft nor
        // withdrawn input should keep a failed settlement's slot forever.
        if (this.retryStop ? ctx.isIdle() && !this.standaloneWorkers && !this.dialog && !this.compacting : this.safe()) {
          // An exhausted ledger retry or cancelled worker cannot prove success.
          this.settled(false, this.failure ?? (this.retryStop ? "Previous settlement failed" : "Worker delivery interrupted"));
          this.warn("Settlement or worker delivery interrupted; inspect /threads");
        }
        return;
      }
      if (!job && runtime.auto && !runtime.busy && !this.assigned && !this.launching && !this.editing && this.safe() && this.pane &&
          canClose(db, this.id, this.token) && canAutoClose(this.pane)) {
        // Never operate on another process's pane. Recheck reuse, ownership
        // and intervention after tmux probes, then shut down our own Pi only.
        const close = this.write(db => {
          if (!canClose(db, this.id, this.token)) return false;
          db.run("UPDATE runtimes SET closing=1 WHERE thread=?", this.id);
          return true;
        });
        if (close) { clearInterval(this.timer); ctx.shutdown(); return; }
      }
      if (this.version && (!job || this.version !== stamp(job)) && !ctx.isIdle()) this.abort(ctx);
      if (this.queued && Date.now() - this.queued > 15_000 && ctx.isIdle()) {
        this.queued = 0;
        this.settled(false, "Pi did not start the queued turn");
        this.warn("Pi did not start the queued turn; inspect /threads");
        return;
      }
      if ((job || runtime.auto) && Date.now() > this.sweep) {
        this.sweep = Date.now() + 4000;
        reconcile(db);
      }
      this.footer(job);
      if (!job || held(db, job) || db.thread(this.id)?.diverged) return;
      const idle = !runtime.busy && this.safe();
      if (idle && delivery(db, job) && room(db, job, this.limit)) {
        const parent = job.state === "queued" ? probeParent(db, job) : null;
        const selection = !job.admitted || this.restoring ? new BriefSelection(ctx, db, job, this.restoring) : undefined;
        const reason = (job.admitted ? selection?.restoreProblem(ctx) : undefined) ?? routingProblem(db, ctx);
        if (reason) {
          this.write(db => {
            const live = this.current();
            if (live && stamp(live) === stamp(job)) interrupt(db, live, reason);
          });
          return this.warn(reason);
        }
        const batch = this.write(db => nextBatch(db, db.job(job.id), this.limit, parent));
        if (batch) {
          this.version = stamp(job);
          this.queued = Date.now();
          this.selection = selection;
          const message = selection && !job.admitted ? { ...batch,
            details: { ...batch.details, previous: selection.previous, selection: selection.requested } } : batch;
          this.pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
          return;
        }
      }
      // Launch is not delivery. Explicitly prepared independent work need
      // not wait for the parent's model, tool, or foreground worker to finish.
      if (!idle && (!runtime.busy || ctx.isIdle() || this.queued || this.handoff || ctx.signal?.aborted ||
          this.version !== stamp(job) || job.state !== "running" || job.wait || !this.readyForLaunch())) return;
      if (this.launching || this.failure || !job.admitted || draining(db, job)) return;
      if (db.children(job.id).some(child => ready(db, child, this.limit))) {
        if (!this.pane) return this.warn("Reopen the coordinator in tmux to dispatch queued work", "attention");
        verifyFile(db.thread(this.id)!);
        const spec = this.write(db => {
          const live = db.job(job.id);
          if (stamp(live) !== stamp(job)) return;
          return dispatch(db, live, this.limit);
        });
        if (spec) {
          this.launching = this.launch(spec);
          void this.launching.catch(error => this.warn(String(error))).finally(() => { this.launching = undefined; });
        }
      }
    } catch (error) {
      // Periodic work (including a rolled-back reservation) retries next tick.
      if (!ledgerBusy(error)) this.warn(String(error));
    }
  }

  private footer(job?: Assignment) {
    let text: string | undefined;
    if (job) {
      const children = this.db.children(job.id);
      const inbox = this.db.pending(job.id);
      const unread = inbox.filter(m => !m.receipt && automatic(m)).length;
      const interrupted = children.filter(child => child.state === "interrupted");
      // Notifi drops alerts during a run. Wait until the coordinator has
      // had a chance to resolve the report before flagging a stranded child.
      if (job.state === "waiting" && this.ctx.isIdle() && !this.standaloneWorkers && !this.compacting && !this.dialog &&
          (held(this.db, job) || !delivery(this.db, job, inbox))) {
        const problem = children.find(child => {
          const runtime = this.db.runtime(child.thread);
          return runtime?.stalled || (!runtime && child.state === "waiting");
        });
        if (interrupted.length) {
          const ids = interrupted.map(child => child.id).join(", ");
          this.warn(`Coordination incomplete: ${ids} interrupted; inspect /threads pick`, "error", ids);
        } else if (problem) {
          const why = problem.state === "waiting" ? "offline" : "starting; check project trust";
          this.warn(`${problem.id} ${why} with /threads open ${problem.id}`, "attention", problem.id);
        } else if (this.warning?.child) this.warning = undefined;
      }
      const state = job.state === "interrupted" ? "interrupted" : held(this.db, job) ? "paused" :
        draining(this.db, job) ? "starts paused" : job.wait === "children" ? undefined : job.wait;
      const parts = [...childCounts(this.db, children), unread && `${unread} unread`, state, ...nestedCounts(this.db, job.id)].filter(Boolean);
      if (parts.length) text = ` ${parts.join(" · ")}`;
    }
    if (this.status !== text) this.ctx.ui.setStatus("threads", this.status = text);
  }

  stopWorkers() { this.pool.closing = true; }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.stopWorkers();
    clearInterval(this.timer);
    for (const off of this.off) off();
    this.ctx.ui.setStatus("threads", undefined);
    try {
      // The two extensions may receive session_shutdown in either order.
      // Finish cancellation and ledger writes before dropping the owner.
      await this.link?.shutdown();
      await this.launching?.catch(() => {});
      // /new, /resume and reload keep this PID alive. Reconciliation
      // cannot distinguish a failed release from a live writer.
      for (;;) {
        try {
          this.db.write(() => {
            const runtime = this.db.runtime(this.id);
            if (runtime?.token !== this.token) return;
            const job = this.localStop && this.current();
            if (job) this.db.run("UPDATE assignments SET paused=1 WHERE id=?", job.id);
            release(this.db, runtime, "Closed while executing");
          });
          break;
        } catch (error) {
          if (!ledgerBusy(error)) throw error; // SQLITE_BUSY
          await delay(250);
        }
      }
    } finally { this.db.close(); }
  }
}

function recoveryNotice(db: Store, children: Assignment[]) {
  const ids = children.map(c => c.id + (humanStop(db, c) ? " (human review required)" : ""));
  return `Coordination incomplete: interrupted assignments ${ids.join(", ")}. ` +
    "Inspect partial work before continuing. For technical interruptions you are covering yourself, use thread_takeover after inspection. " +
    "Otherwise explain the blocker and wait for human recovery. Never replay edits or bypass a user stop. This is not approval.";
}

function childCounts(db: Store, children: Assignment[]) {
  const counts = new Map<string, number>();
  for (const child of children) {
    const state = child.state === "interrupted" ? "interrupted" :
      child.wait === "user" || child.wait === "parent" ? "blocked" :
      child.state === "running" ? "running" : held(db, child) || child.wait === "paused" ? "paused" :
      child.state === "queued" && child.attempt ? "starting" : child.state;
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, n]) => `${n} ${state}`);
}

function stamp(job: Assignment) { return `${job.id}:${job.revision}`; }
