import { resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { truncateHead, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { exactModel, model, modelGuidance, resolveSelection, thinking } from "../delegate/src/selection.ts";
import type { Conversation, Review } from "./conversation.ts";
import type { Member } from "./member.ts";
import { location } from "./checkout.ts";
import { check } from "./store.ts";
import { pendingWork } from "./mail.ts";
import { actionKey, cancel, coordinator, create, draining, inform, parked, pause, pauseTicket, permit, post, resumePause, scope, start, takeOver, touch, wait } from "./work.ts";
import { createWorktree, worktreeStatus } from "./worktree.ts";
import { describe } from "./ui.ts";

const required = (description: string, maxLength = 4000) => Type.String({ description, minLength: 1, maxLength });
const brief = required("Task and why, relevant decisions, references and risks, deliverable, verification and evidence to return (including dissent)", 16000);
const id = required("Assignment ID from thread_status", 128);
const review = Type.Optional(Type.Object({
  include: Type.Array(required("Whole interactive input ID from thread_status relevant to this task", 128)),
  limits: Type.Optional(required("Additional restrictions ONLY; never authorization")),
}, { description: "For the first assignment only: select applicable earlier directions after reading thread_status. Never include old approvals." }));
const serial = { executionMode: "sequential", exposure: "model-only" } as const;
function result<T>(text: string, details: T, terminate = false) {
  const { content, truncated } = truncateHead(text);
  return { content: [{ type: "text" as const, text: content + (truncated ? "\n[Truncated; inspect /threads for details]" : "") }], details, terminate };
}

export function registerTools(pi: ExtensionAPI, member: (ctx: ExtensionContext) => Promise<Member>,
  registered: (ctx: ExtensionContext) => Member | undefined, conversation: Conversation) {
  function directive(m: Member, review?: Review) {
    if (!m.current() && !m.assigned) return conversation.directive(m.ctx.sessionManager, m.db.thread(m.id)!.anchor, review);
  }

  pi.registerTool({
    ...serial, name: "thread_create", label: "Create thread",
    description: [
      "Queue a durable, interactive Pi in another tmux window. A thread can delegate to subagents or other threads, coordinate decisions with you and ask the user directly.",
      "Choose both model and thinking for a fresh thread. With reuse, omitted values keep that session's selection.", modelGuidance,
      "Don't repeat the inherited directive and shared limits in the brief. The child doesn't get your conversation, local overrides or old approvals. Add narrower limits in constraints. Ready work starts as capacity and checkout rules allow, even while you work. Results arrive automatically; end your turn when waiting, never poll. Requires a saved interactive tmux session.",
    ].join(" "),
    promptGuidelines: [
      "If you already know the actionable answer to a user's request, give it before lengthy setup or delegation, not just a promise to answer. Keep exploratory discussion separate from execution unless asked to act.",
      "For large tasks, the main session owns the plan, decomposition, architecture, integration decisions and final quality. As coordinator, delegate broad reading, heavy implementation, lengthy integration and verification, and log analysis via thread_create or subagent. Handle small tasks directly.",
      "If planning both thread_create and subagent, create threads before launching standalone background workers. In a thread, background results arrive as mail; end the turn to wait. Reuse a worker only within the same assignment and revision.",
      "Before the first thread_create or thread_handoff in a multi-prompt conversation, use thread_status to review prior user directions. Carry forward every applicable limit, not past approvals.",
    ],
    parameters: Type.Object({
      review,
      key: required("Stable unique decision key; retry with the same key", 128), name: required("Display name", 80),
      cwd: required("Working directory; source checkout root for worktree isolation"), brief,
      model: Type.Optional(model), thinking: Type.Optional(thinking),
      isolation: Type.Optional(StringEnum(["worktree"] as const, { description:
        "Opt in only for a trusted local Git root. Prepare retained detached HEAD now (committed files only; no dirty files or setup). No planned/reuse/parallel. Integrate and clean up manually." })),
      constraints: Type.Optional(required("Additional limits only; no approvals")),
      planned: Type.Optional(Type.Boolean({ description: "Tentative. Do not dispatch until thread_start prepares it." })),
      reuse: Type.Optional(required("Saved idle thread's session ID in this tree (inherits old context, not authority)")),
      parallel: Type.Optional(Type.Boolean({ description: "Allow independent work alongside another editor in the same checkout" })),
      priority: Type.Optional(Type.Integer({ minimum: -100, maximum: 100, description: "Higher ready work first; default 0" })),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      // The catalog can change after a durable decision. Match retries
      // against its recorded choice; only validate availability for new work.
      function validateSelection() {
        if (p.model !== undefined && p.thinking !== undefined) resolveSelection(ctx, { model: p.model, thinking: p.thinking });
        else {
          check(p.reuse, "Choose both model and thinking for a fresh thread.");
          if (p.model !== undefined) exactModel(ctx, p.model);
        }
      }
      const m = await member(ctx);
      check(m.pane, "Start the coordinator in tmux");
      const selection = { model: p.model, thinking: p.thinking };
      if (p.isolation === "worktree") {
        const job = await createWorktree(m, p, directive(m, p.review), _signal, validateSelection);
        const tree = m.db.worktree(job.thread)!;
        const details = { id: job.id, thread: job.thread, state: job.state, ...selection, isolation: p.isolation,
          source: tree.source, destination: tree.destination, base: tree.base, detached: true, phase: tree.phase, error: tree.error };
        return { ...result(`${job.id} ${job.state} · session ${job.thread} · ${job.model} ${job.thinking}. ${worktreeStatus(tree)} Dirty, untracked and ignored files stay behind.`, details),
          isError: tree.phase !== "ready" };
      }
      const dest = location(resolve(ctx.cwd, p.cwd));
      const job = await m.decide((db, parent) => create(db, parent, { ...p, ...dest }, validateSelection), directive(m, p.review));
      const details = { id: job.id, thread: job.thread, state: job.state, ...selection };
      const next = job.state === "planned" ? "Prepare with thread_start or cancel; tentative work cannot wake you."
        : "Queued work can start now. End your turn to wait or release a shared checkout.";
      return result(`${JSON.stringify(details)}. ${next}`, details);
    },
  });
  pi.registerTool({
    ...serial, name: "thread_start", label: "Prepare assignment",
    description: "Supply a current complete brief for your planned assignment and queue it for dispatch.",
    parameters: Type.Object({ id, brief }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      await m.decide((db, parent) => start(db, parent, p.id, p.brief));
      return result(`Queued ${p.id}`, {});
    },
  });
  pi.registerTool({
    ...serial, name: "thread_status", label: "Thread status",
    description: "Inspect this assignment, authority, inbox and child decisions (50 KB/2000 lines). Before first delegation or handoff, review earlier directions for the assignment. Do not poll.",
    parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0, description: "Next conversation review offset if provided" })) }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = registered(ctx);
      if (!m) return result(conversation.preview(ctx.sessionManager, null, p.offset), { standaloneReview: true });
      const job = m.current();
      if (!job) return result(conversation.preview(ctx.sessionManager, m.db.thread(m.id)!.anchor, p.offset), {});
      if (!job.admitted) return result("No admitted assignment.", {});
      return result(`${scope(m.db, job)}\n${describe(m.db, job, false)}`, {});
    },
  });
  pi.registerTool({
    ...serial, name: "thread_send", label: "Send thread message",
    description: "Send to a direct parent or child assignment. You must include replyTo to answer a blocker. Use progress:true for routine updates (passive). Send decisions or material changes promptly without copying private conversation. Never grants permission.",
    parameters: Type.Object({ id, text: required("Message"), replyTo: Type.Optional(required("Question ID")), progress: Type.Optional(Type.Boolean()) }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      const sent = await m.decide((db, from) => {
        const to = db.job(p.id);
        check((coordinator(from) === to.id || coordinator(to) === from.id) && db.current(to.thread)?.id === to.id,
          "Not your active parent or child");
        const id = post(db, from, to.id, p.replyTo ? "reply" : p.progress ? "progress" : "update", p.text, p.replyTo);
        return { id, started: !!to.admitted, state: to.state };
      });
      return result(!sent.started ? `Queued ${sent.id}; recipient has not started (${sent.state}).` :
        `Sent ${sent.id}${p.progress && !p.replyTo ? " (passive)" : ""}`, sent);
    },
  });
  pi.registerTool({
    ...serial, name: "thread_block", label: "Ask for a decision",
    description: "Ask the parent for guidance and stop, or ask the human directly in this window. Only a human can widen authority. For an exception specify the exact next tool call for one-use confirmation.",
    parameters: Type.Object({ on: StringEnum(["user", "parent"] as const), question: required("What is blocked and why?", 1500),
      approval: Type.Optional(Type.Object({ tool: required("Action tool e.g. bash", 128), args: required("Exact JSON arguments", 8000) })) }),
    async execute(_id, p, signal, _update, ctx) {
      const m = await member(ctx);
      if (p.on === "parent") {
        check(!p.approval, "Only the user can approve");
        const question = await m.decide((db, job) => {
          check(coordinator(job), "No parent");
          // Don't release capacity until settlement; a mixed tool batch
          // may still have work even though this result is terminating.
          db.run("UPDATE assignments SET wait='parent' WHERE id=?", job.id);
          return inform(db, job, p.question, "question");
        });
        return result(`Waiting on ${question}.`, {}, true);
      }
      const approval = p.approval;
      check(!approval || !/^(?:thread_|subagent|codemode)/.test(approval.tool), "Request the direct action, not delegation");
      const key = approval && actionKey(approval.tool, JSON.parse(approval.args));
      await m.decide((db, job) => wait(db, job, "user"));
      const answer = key ? await ctx.ui.confirm("Allow once for this assignment?", `${p.question}\n${key}`, { signal })
        : await ctx.ui.input(p.question, "Reply locally", { signal });
      signal?.throwIfAborted();
      await m.answer((db, job) => {
        touch(db, job, "Human addressed a blocker directly. No transferable approval.");
        if (key) permit(db, job, key, p.question, answer === true);
      });
      if (answer === undefined) { ctx.abort(); throw new Error("Question dismissed"); }
      return result(key ? answer ? "Allowed once here for the exact call." : "Denied." : `Local human answer (private): ${answer}`, {});
    },
  });
  pi.registerTool({
    ...serial, name: "thread_complete", label: "Report assignment",
    description: "Stage your final child assignment report. Resolve all workers and children first. Then finish with a normal final reply and no further tool calls. Only successful settlement publishes the report.",
    parameters: Type.Object({ summary: required("Result"), changes: required("Files and other changes"), verification: required("Checks, results and decisive evidence, not raw logs"),
      issues: required("Unresolved issues, risks or dissent, or none"), failed: Type.Optional(Type.Boolean({ description: "Report failure rather than success" })) }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      await m.decide((db, job) => {
        check(!parked(db, job), "Your coordination is paused; leave the assignment open until resumed");
        check(job.parent && !pendingWork(db, job) && !m.standaloneWorkers && !ctx.hasPendingMessages() && !job.wait,
          "Only for child assignments after resolving pending work and reports");
      });
      m.stage = p;
      return result("Report staged. Finish with a short reply now.", p);
    },
  });
  pi.registerTool({
    ...serial, name: "thread_pause", label: "Pause new assignments",
    description: "Stop new starts throughout your subtree (or one direct child's subtree) until resumed. Let admitted assignments finish. Your own pause parks ordinary reports; answer outstanding blockers and end your turn. Use when the user wants no further starts.",
    parameters: Type.Object({ id: Type.Optional(id) }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      const target = await m.decide((db, issuer) => pause(db, issuer, p.id));
      return result(`New starts paused under ${target}. In-flight work may finish. Wait for the user to request resumption.`, { target });
    },
  });
  pi.registerTool({
    ...serial, name: "thread_resume", label: "Resume new assignments",
    description: "Only when the user asks: confirm lifting your thread_pause here (or on a direct child). Never clears other holds, /threads pauses or interruptions. Inspect thread_status first.",
    parameters: Type.Object({ id: Type.Optional(id) }),
    async execute(_id, p, signal, _update, ctx) {
      const m = await member(ctx);
      const ticket = await m.decide((db, issuer) => {
        const current = pauseTicket(db, issuer, p.id);
        wait(db, issuer, "user");
        return current;
      });
      const ok = await ctx.ui.confirm(`Allow new starts under ${ticket.target} again?`,
        describe(m.db, m.db.job(ticket.target), true), { signal });
      signal?.throwIfAborted();
      await m.answer((db, issuer) => {
        touch(db, issuer, "Human addressed a pause directly. No transferable approval.");
      });
      if (!ok) return result("Not resumed. Leave paused until asked again.", {});
      const remaining = await m.decide((db, issuer) => resumePause(db, issuer, ticket));
      return result(`Lifted your pause on ${ticket.target}.` + (remaining ? " Other stops still apply." : " Inspect remaining work."), {});
    },
  });
  pi.registerTool({
    ...serial, name: "thread_takeover", label: "Take over interrupted work",
    description: "After receiving your direct child's interruption report, inspect partial edits and running processes. Take responsibility for the remaining work yourself. Retires that assignment without resuming it, granting authority or claiming child success. Never bypass a user stop.",
    parameters: Type.Object({ id, evidence: required("What you inspected, partial effects and what you will finish or verified yourself") }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      await m.decide((db, parent) => takeOver(db, parent, p.id, p.evidence));
      return result(`Took over ${p.id}. Finish and verify the remaining work within your own scope.`, { id: p.id });
    },
  });
  pi.registerTool({
    ...serial, name: "thread_cancel", label: "Cancel assignment",
    description: "Cancel your direct child assignment without deleting the conversation. If it started, check for in-flight changes.",
    parameters: Type.Object({ id, subtree: Type.Optional(Type.Boolean()) }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      const outcome = await m.decide((db, parent) => cancel(db, db.job(p.id), !!p.subtree, parent));
      return result(`Cancelled ${p.id}: ${outcome}`, {});
    },
  });
  pi.registerTool({
    ...serial, name: "thread_handoff", label: "Refresh thread context",
    description: "As the last call, deliberately replace conversation context with a curated summary and continue this same saved thread. Preserve decisions, constraints, paths, verification and unresolved reports. History remains on disk.",
    parameters: Type.Object({ review, summary: required("Self-contained handoff", 24000), next: required("Next step") }),
    async execute(_id, p, _signal, _update, ctx) {
      const m = await member(ctx);
      await m.decide((db, job) => {
        check(!draining(db, job), "Starts paused; defer handoff until resumed");
        check(!m.standaloneWorkers && !db.working(job.id) && !ctx.hasPendingMessages() &&
          !db.pending(job.id).some(mail => mail.kind === "worker" && !mail.receipt), "Resolve pending input and local workers first");
      }, directive(m, p.review));
      m.handoff = p;
      return result("Refresh requested at the next safe boundary.", {}, true);
    },
  });
}
