import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { getAgentDir, SessionManager, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorkerBinding, WorkerLink } from "../workers.ts";
import { discoverAgents, resolveLoadout, writable } from "./src/agents.ts";
import { standaloneResults } from "./src/delivery.ts";
import { model, modelGuidance, select, thinking, type Selection } from "./src/selection.ts";
import { pruneWorkers, WorkerFiles } from "./src/retention.ts";
import { describe, selectionDetails, Runner, type Outcome, type Task } from "./src/run.ts";

interface Settings { subagents?: { concurrency?: unknown; inactivityTimeout?: unknown } }
const positive = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback);

export default function delegate(pi: ExtensionAPI) {
  // Depth guard: a worker whose profile loads this extension anyway gets no subagent tools.
  if (process.env.PI_SUBAGENT === "1") return;
  let runner: Runner | undefined;
  const files = new WorkerFiles();
  const wake = new EventEmitter();
  const results = standaloneResults(pi);
  // User steering is still one message per turn by default. Track it
  // separately from worker results: only the former can be cleared.
  let sequence = 0;
  let steers: number[] = [];
  let starting: "prompt" | "steers" | undefined;
  let preview: { head?: { role: string }; atTurnEnd: number; through: number; visible?: boolean } | undefined;
  let offBoundary: (() => void) | undefined;

  function discardSteers(through: number, after = 0) {
    steers = steers.filter((n) => n <= after || n > through);
  }

  // Before a custom head, no user message has been delivered. A visible
  // queue becoming empty proves a clear; an already empty UI proves nothing.
  function observeClear(ctx: ExtensionContext) {
    if (preview?.visible && !ctx.hasPendingMessages()) discardSteers(preview.atTurnEnd);
  }

  function clearSteers() {
    steers = [];
    preview = undefined;
    offBoundary?.();
    offBoundary = undefined;
  }

  pi.on("before_agent_start", () => { starting = "prompt"; });
  pi.on("turn_start", (_event, ctx) => {
    observeClear(ctx);
    // Pi has selected the head and prepared the turn but hasn't removed
    // that head from the UI queue yet. An empty UI here means clear_queue
    // can have dropped the tail. After delivery the UI is ambiguous: the
    // prompt may already have removed a matching (even expanded) steer.
    if (preview?.head?.role === "user" && steers.length > 1 && !ctx.hasPendingMessages()) {
      const { through } = preview;
      steers = steers.filter((n, i) => i === 0 || n > through);
    }
  });
  pi.on("message_start", ({ message }, ctx) => {
    // An idle result or fresh prompt goes before any old RPC backlog.
    const initial = starting === "prompt" && (message.role === "user" || message.role === "custom");
    if (initial) starting = "steers";
    if (message.role === "assistant") starting = undefined;
    // A different first queued delivery proves the previewed batch was
    // cleared. An empty UI at input time doesn't: a duplicate can be hidden.
    if (!initial && preview?.head && message !== preview.head && message.role === "user") {
      discardSteers(preview.atTurnEnd);
    }
    if (message.role === "user" && !initial && steers.length) {
      // Pi can select a follow-up, then receive steers while preparing
      // that turn. Only infer FIFO order for startup or previewed steers.
      if (starting === "steers" || (preview && steers[0]! <= preview.through)) {
        const position = steers.shift()!;
        // Steers arriving in agent_end can survive RPC abort without a
        // previewed head. Consuming one confirms the rest of that batch.
        if (preview && position <= preview.through) preview = undefined;
      } else if (!ctx.hasPendingMessages()) steers.shift();
    }
    if (message === preview?.head) preview = undefined;
    if (message.role === "assistant" && preview) {
      // No delivery from the previewed batch. Keep fresh arrivals only.
      discardSteers(preview.through);
      preview = undefined;
    }
    if (offBoundary && !steers.length) clearSteers();
  });
  pi.on("input", ({ streamingBehavior }, ctx) => {
    observeClear(ctx);
    if (streamingBehavior !== "steer") return;
    // Only late arrivals lack a previewed head to confirm delivery.
    if (preview && steers.length && !ctx.hasPendingMessages()) discardSteers(preview.through, preview.atTurnEnd);
    steers.push(++sequence);
    offBoundary ??= pi.on("turn_end", ({ context }, ctx) => {
      const [head] = context.pendingMessages;
      // Pi lists deferred appends after the selected queue head. They
      // aren't themselves queued and won't generate a steering event.
      if (!head || !steers.length || (head.role === "custom" && head.customType === "subagent-result")) return clearSteers();
      const visible = head.role === "custom" && ctx.hasPendingMessages();
      preview = { head, atTurnEnd: sequence, through: sequence, visible };
    });
    wake.emit("resume", "Interrupted by user input.");
  });
  // RPC abort need not clear the user queue.
  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (!aborted) return clearSteers();
    observeClear(ctx);
    const atTurnEnd = preview?.atTurnEnd ?? 0;
    if (steers.length && !ctx.hasPendingMessages()) discardSteers(sequence, atTurnEnd);
    if (steers.length) preview = { head: preview?.head, atTurnEnd, through: sequence };
    else clearSteers();
  });

  let closing: Promise<void> | undefined;
  function closeRunner() {
    if (runner) closing = runner.dispose();
    runner = undefined;
    starting = undefined;
    clearSteers();
    results.clear();
    wake.emit("resume", "Session closed.");
    return closing;
  }

  const link: WorkerLink = {
    shutdown: async () => { await closeRunner(); },
    pending: () => false,
  };

  function activity(ctx: ExtensionContext, active: number, queued: number, managed: number) {
    ctx.ui.setStatus("subagents", active + queued ? `󱚝 ${active}${queued ? ` +${queued} queued` : ""}` : undefined);
    pi.events.emit("delegate:activity", managed ? { active, queued, managed } : { active, queued });
  }

  function runnerFor(ctx: ExtensionContext, create = false): Runner {
    const root = join(getAgentDir(), "subagents", ctx.sessionManager.getSessionId());
    files.open(root, create);
    if (runner?.root === root) return runner;
    if (runner) void closeRunner();
    const settings = (pi.getSettings() as Settings).subagents ?? {};
    const concurrency = Math.max(1, Math.floor(positive(settings.concurrency, 32)));
    runner = new Runner(root, concurrency, positive(settings.inactivityTimeout, 600) * 1000,
      (active, queued, managed) => activity(ctx, active, queued, managed), text => ctx.ui.notify(text, "warning"));
    return runner;
  }

  async function run(ctx: ExtensionContext, r: Runner, binding: WorkerBinding | undefined, task: Task, message: string, background: boolean | undefined,
    signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback, next?: Selection) {
    const { sessionId, loadout } = task.meta;
    const lease = binding && await r.reserve(task, binding, {
      name: task.name, sessionId, agent: loadout.agent, cwd: loadout.cwd, writable: writable(loadout), background: !!background,
    }, signal);
    if (next && (next.model !== loadout.model || next.thinking !== loadout.thinking)) {
      (task.meta.previous ??= []).push({ model: loadout.model, thinking: loadout.thinking });
      Object.assign(loadout, next);
    }
    if (background) {
      r.start(task, message, {
        background: true, lease, resume: !!next,
        // Foreground usage is already accounted for on the tool result.
        onUsage: (record) => pi.appendUsage(record),
        onFinish(outcome) {
          if (r.disposed) return;
          // Threads has already committed this exact invocation to its inbox
          // (or discarded it). A generic result could wake a different assignment.
          if (!lease) results.deliver(ctx, outcome);
          wake.emit("resume", `${task.name}: ${task.meta.status}.`);
        },
      });
      const wait = lease ? "Results arrive as thread mail. End your turn to wait; don't poll." :
        "Its result arrives automatically. When independent work runs out, call subagent_wait instead of sleeping or polling.";
      return { content: [{ type: "text" as const, text: `Started ${describe(task.meta)} in the background (${task.meta.status}). ${wait}` }], details: { name: task.name, ...selectionDetails(task.meta) } };
    }
    const outcome = await new Promise<Outcome>((onFinish) => r.start(task, message, {
      signal, lease, resume: !!next, onFinish,
      onUpdate: (text) => onUpdate?.({ content: [{ type: "text", text: `${describe(task.meta)}: ${text}` }], details: { name: task.name } }),
    }));
    const details = lease ? { ...outcome.details, threadWorker: lease.id } : outcome.details;
    return { content: [{ type: "text" as const, text: outcome.text }], details, usage: outcome.usage, isError: !outcome.ok };
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    link.closing?.();
    const closing = closeRunner();
    // Teardown cancels work; don't signal a normal drain to activity
    // watchers that haven't received session_shutdown yet.
    ctx.ui.setStatus("subagents", undefined);
    try { await closing; } finally { files.close(); }
  });

  const background = Type.Optional(Type.Boolean({ description: "Return immediately only if you have independent work. When ready to wait, use subagent_wait or end your turn in a thread." }));

  function registerSubagent(profiles: string) {
    // Never executionMode "sequential": that would serialize the whole turn.
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      promptGuidelines: ["Use codemode for programmatic batches. Prefer subagent when one agent can complete the work independently."],
      description: [
        "Run a headless worker that cannot delegate. Prefer thread_create if the agent could use its own subagents or needs to collaborate with you or the user.",
        "Choose the least access needed.", profiles,
        "Choose model and thinking independently of access.", modelGuidance,
        "For an independent review, start a fresh worker without the implementer's conclusions.",
        "Give it a self-contained task; it does not see your conversation. By default the call waits and returns the worker's final answer; several calls in one turn run in parallel.",
        "Use background: true only when you have independent work to do. Results arrive between tool calls or wake you when idle. When you need a result, call subagent_wait or end your turn in a thread; don't sleep, poll or redo the worker's task.",
        "A blocked worker says what it needs; answer with subagent_continue.",
      ].join(" "),
      parameters: Type.Object({
        agent: Type.String({ description: "Capability profile name" }),
        task: Type.String({ description: "Task, rationale, references and limits (shared limits supplied only within thread assignments). Request decisive evidence, not raw logs." }),
        model,
        thinking,
        name: Type.Optional(Type.String({ description: "Task name, unique in this session; default <agent>-<n>" })),
        cwd: Type.Optional(Type.String({ description: "Working directory; default the parent's" })),
        background,
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const { agents, warnings } = discoverAgents(ctx.cwd, ctx.isProjectTrusted());
        const agent = agents.find((a) => a.name === params.agent);
        if (!agent) {
          throw new Error(`Unknown profile '${params.agent}'. Available: ${agents.map((a) => a.name).join(", ") || "none"}.${warnings.length ? `\nBroken profiles:\n${warnings.join("\n")}` : ""}`);
        }
        const loadout = resolveLoadout(agent, pi, ctx, params);
        const r = runnerFor(ctx, true);
        const binding = link.binding?.();
        const task = r.create(params.name, loadout, binding?.owner);
        return run(ctx, r, binding, task, params.task, params.background, signal, onUpdate);
      },
    });
  }

  // Register before other extensions inspect the tool inventory, then refresh
  // the description once Pi has resolved project trust.
  registerSubagent("");
  pi.on("session_start", (_event, ctx) => {
    link.pending = () => results.pending(ctx);
    pi.events.emit("delegate:connect", link);
    const agent = getAgentDir();
    const id = ctx.sessionManager.getSessionId();
    try { files.resume(join(agent, "subagents"), id, ctx.sessionManager.getSessionFile()); }
    catch (error) { ctx.ui.notify(`Cannot protect open worker files: ${error}`, "warning"); }
    if (ctx.mode === "tui") {
      void pruneWorkers(agent, id, link.canPrune).catch(() => { /* optional, retry next session */ });
    }
    const { agents } = discoverAgents(ctx.cwd, ctx.isProjectTrusted());
    registerSubagent("Profiles: " + (agents.map((a) => `${a.name}: ${a.description}`).join(" ") || "none available."));
  });

  pi.registerTool({
    name: "subagent_continue",
    label: "Continue subagent",
    description: "Resume a finished worker with its session and capabilities. Never across assignment or scope revisions. Optionally change model or thinking; omitted values keep the latest selection. For an independent opinion start a fresh worker. Waits unless background is true.",
    parameters: Type.Object({
      name: Type.String({ description: "Task name from the subagent result" }),
      message: Type.String(),
      model: Type.Optional(model),
      thinking: Type.Optional(thinking),
      background,
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const r = runnerFor(ctx);
      const task = r.load(params.name);
      const binding = link.binding?.();
      const { loadout, owner } = task.meta;
      if (owner?.assignment !== binding?.owner.assignment || owner?.revision !== binding?.owner.revision) {
        throw new Error("Worker belongs to a different assignment or revision. Start a fresh worker.");
      }
      if (!SessionManager.findById(loadout.cwd, task.meta.sessionId, join(task.dir, "session"))) {
        throw new Error("No matching worker transcript. Inspect any partial edits and start a fresh worker.");
      }
      const next = select(ctx, { model: params.model ?? loadout.model, thinking: params.thinking ?? loadout.thinking });
      return run(ctx, r, binding, task, params.message, params.background, signal, onUpdate, next);
    },
  });

  pi.registerTool({
    name: "subagent_wait",
    label: "Wait for subagent",
    description: "Wait for the next background worker to finish. Returns immediately if a result is queued or no background workers remain. The answer arrives separately as a subagent-result message or thread mail.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const r = runnerFor(ctx);
      let text: string;
      if (steers.length) text = "Interrupted by user input.";
      else if (results.pending(ctx) || link.binding?.()?.pending()) text = "A background result is queued.";
      else if (!r.hasBackground) text = "No background workers running or queued.";
      else [text] = await once(wake, "resume", { signal });
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "subagent_cancel",
    label: "Cancel subagent",
    description: "Kill a running background worker or remove a queued one.",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!runnerFor(ctx).cancel(params.name)) throw new Error(`No running or queued subagent named '${params.name}'.`);
      return { content: [{ type: "text", text: `Cancelled ${params.name}.` }], details: { name: params.name } };
    },
  });

  pi.registerCommand("subagents", {
    description: "List this session's subagents, or cancel one: /subagents cancel <name>",
    handler: async (args, ctx) => {
      const r = runnerFor(ctx);
      const [verb, name] = args.trim().split(/\s+/);
      if (verb === "cancel" && name) {
        ctx.ui.notify(r.cancel(name) ? `Cancelled ${name}` : `No running or queued subagent named ${name}`, "info");
        return;
      }
      const lines = r.list().map(task => {
        const { meta, dir } = task;
        const assignment = meta.owner ? ` · ${meta.owner.assignment} r${meta.owner.revision}` : "";
        return `${describe(meta)} · ${r.status(task)}${assignment}\n  pi --session-dir ${join(dir, "session")} --session ${meta.sessionId}`;
      });
      ctx.ui.notify(lines.join("\n") || "No subagents in this session.", "info");
    },
  });
}
