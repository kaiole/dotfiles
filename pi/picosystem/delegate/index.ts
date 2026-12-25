import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { getAgentDir, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { discoverAgents, resolveLoadout, select, THINKING_LEVELS } from "./src/agents.ts";
import { describe, selectionDetails, Runner, type Outcome, type Task } from "./src/run.ts";

interface Settings { subagents?: { concurrency?: unknown; inactivityTimeout?: unknown } }
const positive = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback);

export default function delegate(pi: ExtensionAPI) {
  // Depth guard: a worker whose profile loads this extension anyway gets no subagent tools.
  if (process.env.PI_SUBAGENT === "1") return;
  let runner: Runner | undefined;
  const wake = new EventEmitter();
  const pending = new Set<string>();
  let ready: string | undefined;

  function resume(text: string) {
    ready = text;
    wake.emit("resume", text);
  }
  pi.on("turn_start", () => { ready = undefined; });

  // A worker can finish while the model is deciding to wait. Pi may steer
  // just one result per turn; don't wait on a slower sibling before delivery.
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom" && message.customType === "subagent-result") {
      pending.delete((message.details as { name: string }).name);
    }
  });
  pi.on("input", ({ streamingBehavior }) => {
    if (streamingBehavior === "steer") resume("Interrupted by user input.");
  });

  function closeRunner() {
    const closing = runner?.dispose();
    runner = undefined;
    pending.clear();
    ready = undefined;
    wake.emit("resume", "Session closed.");
    return closing;
  }

  function activity(ctx: ExtensionContext, active: number, queued: number) {
    ctx.ui.setStatus("subagents", active + queued ? `agents ${active} running${queued ? ` · ${queued} queued` : ""}` : undefined);
    pi.events.emit("delegate:activity", { active, queued });
  }

  function runnerFor(ctx: ExtensionContext): Runner {
    const root = join(getAgentDir(), "subagents", ctx.sessionManager.getSessionId());
    if (runner?.root === root) return runner;
    void closeRunner();
    const settings = (pi.getSettings() as Settings).subagents ?? {};
    const concurrency = Math.max(1, Math.floor(positive(settings.concurrency, 4)));
    runner = new Runner(root, concurrency, positive(settings.inactivityTimeout, 600) * 1000,
      (active, queued) => activity(ctx, active, queued));
    return runner;
  }

  async function run(r: Runner, task: Task, message: string, background: boolean | undefined, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback) {
    if (background) {
      r.start(task, message, {
        background: true,
        // Foreground usage is already accounted for on the tool result.
        onUsage: (record) => pi.appendUsage(record),
        onFinish(outcome) {
          if (r.disposed) return;
          // Enqueue the answer before releasing waiters. Cancellation needs no new turn.
          const triggerTurn = outcome.details.status !== "cancelled";
          if (triggerTurn) pending.add(task.name);
          pi.sendMessage({ customType: "subagent-result", content: outcome.text, display: true, details: outcome.details },
            { deliverAs: "steer", triggerTurn });
          resume(`${task.name}: ${task.meta.status}.`);
        },
      });
      return { content: [{ type: "text" as const, text: `Started ${describe(task.meta)} in the background (${task.meta.status}). Its result arrives automatically. When independent work runs out, call subagent_wait instead of sleeping or polling.` }], details: { name: task.name, ...selectionDetails(task.meta) } };
    }
    const outcome = await new Promise<Outcome>((onFinish) => r.start(task, message, {
      signal, onFinish,
      onUpdate: (text) => onUpdate?.({ content: [{ type: "text", text: `${describe(task.meta)}: ${text}` }], details: { name: task.name } }),
    }));
    return { content: [{ type: "text" as const, text: outcome.text }], details: outcome.details, usage: outcome.usage, isError: !outcome.ok };
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    const closing = closeRunner();
    // Teardown cancels work; don't signal a normal drain to activity
    // watchers that haven't received session_shutdown yet.
    ctx.ui.setStatus("subagents", undefined);
    await closing;
  });

  const model = Type.String({ description: "Exact provider/model ID" });
  const thinking = Type.String({ enum: THINKING_LEVELS, description: "Reasoning effort supported by this model" });

  function registerSubagent(profiles: string) {
    // Never executionMode "sequential": that would serialize the whole turn.
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      promptGuidelines: ["Use codemode for programmatic batches and subagents when independent reasoning is useful. Keep delegated tasks focused."],
      description: [
        "Run a headless worker. Choose the least access needed.", profiles,
        "Choose model and thinking independently of access. Consider the delegated task's complexity, how easily you can check the answer and the cost of a mistake. Spend more on hard-to-verify or consequential work.",
        "openai-codex/gpt-6-luna (fast, low cost): low for mechanical tasks, medium for focused exploration.",
        "openai-codex/gpt-6.2-sol: medium for implementation and debugging, high for research, complex fixes and independent reviews.",
        "openai-codex/gpt-6.3-astra (most expensive): high for architecture and high-stakes reviews, xhigh for subtle correctness problems or conflicting evidence.",
        "Give it a self-contained task; it does not see your conversation. By default the call waits and returns the worker's final answer; several calls in one turn run in parallel.",
        "Use background: true only when you have independent work to do. Results arrive between tool calls or wake you when idle. When you need a result, call subagent_wait; don't sleep, poll or redo the worker's task.",
        "A blocked worker says what it needs; answer with subagent_continue. Workers cannot spawn workers.",
      ].join(" "),
      parameters: Type.Object({
        agent: Type.String({ description: "Capability profile name" }),
        task: Type.String({ description: "Complete, self-contained instructions; the parent conversation is not copied" }),
        model,
        thinking,
        name: Type.Optional(Type.String({ description: "Task name, unique in this session; default <agent>-<n>" })),
        cwd: Type.Optional(Type.String({ description: "Working directory; default the parent's" })),
        background: Type.Optional(Type.Boolean({ description: "Return at once; the result arrives later as a message" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const { agents, warnings } = discoverAgents(ctx.cwd, ctx.isProjectTrusted());
        const agent = agents.find((a) => a.name === params.agent);
        if (!agent) {
          throw new Error(`Unknown profile '${params.agent}'. Available: ${agents.map((a) => a.name).join(", ") || "none"}.${warnings.length ? `\nBroken profiles:\n${warnings.join("\n")}` : ""}`);
        }
        const r = runnerFor(ctx);
        const task = r.create(params.name, resolveLoadout(agent, pi, ctx, params));
        return run(r, task, params.task, params.background, signal, onUpdate);
      },
    });
  }

  // Register before other extensions inspect the tool inventory, then refresh
  // the description once Pi has resolved project trust.
  registerSubagent("");
  pi.on("session_start", (_event, ctx) => {
    const { agents } = discoverAgents(ctx.cwd, ctx.isProjectTrusted());
    registerSubagent("Profiles: " + (agents.map((a) => `${a.name}: ${a.description}`).join(" ") || "none available."));
  });

  pi.registerTool({
    name: "subagent_continue",
    label: "Continue subagent",
    description: "Resume a finished worker with its session and capabilities. Optionally change model or thinking; omitted values keep the latest selection. For an independent opinion start a fresh worker. Waits unless background is true.",
    parameters: Type.Object({
      name: Type.String({ description: "Task name from the subagent result" }),
      message: Type.String(),
      model: Type.Optional(model),
      thinking: Type.Optional(thinking),
      background: Type.Optional(Type.Boolean({ description: "Return at once; the result arrives later as a message" })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const r = runnerFor(ctx);
      const task = r.load(params.name);
      const { loadout } = task.meta;
      const next = select(ctx, { model: params.model ?? loadout.model, thinking: params.thinking ?? loadout.thinking });
      if (next.model !== loadout.model || next.thinking !== loadout.thinking) {
        (task.meta.previous ??= []).push({ model: loadout.model, thinking: loadout.thinking });
        Object.assign(loadout, next);
      }
      return run(r, task, params.message, params.background, signal, onUpdate);
    },
  });

  pi.registerTool({
    name: "subagent_wait",
    label: "Wait for subagent",
    description: "Wait for the next background worker to finish. Returns immediately if a result is queued or no background workers remain. The answer arrives separately as a subagent-result message.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const r = runnerFor(ctx);
      let text = "No background workers running or queued.";
      if (r.hasBackground) {
        const next = pending.values().next();
        if (!ready && !next.done) {
          pending.delete(next.value);
          ready = `Result queued for ${next.value}.`;
        }
        text = ready ?? (await once(wake, "resume", { signal }))[0];
      }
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
      const lines = r.list().map((t) => `${describe(t.meta)} · ${t.meta.status}\n  pi --session-dir ${join(t.dir, "session")} --session ${t.meta.sessionId}`);
      ctx.ui.notify(lines.join("\n") || "No subagents in this session.", "info");
    },
  });
}
