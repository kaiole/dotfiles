import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalBashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { backgroundDelivery } from "../delivery.ts";
import { type Job, plain, start, summary, tail } from "./run.ts";

export default function jobs(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT === "1") return;
  const delivery = backgroundDelivery(pi, "jobs");
  const jobs = new Map<string, Job>();
  let dir: string | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let watching: Job | undefined;

  function running() {
    return [...jobs.values()].filter(job => !job.result);
  }

  function refresh(ctx: ExtensionContext) {
    const active = running();
    const extra = active.length > 1 ? ` +${active.length - 1}` : "";
    ctx.ui.setStatus("jobs", active.length ? `job ${summary(active[0])}${extra}` : undefined);
    if (watching) {
      const lines = [`${summary(watching)} · /jobs hide`, ...tail(watching.log, 6).split("\n")];
      ctx.ui.setWidget("jobs", () => ({
        render: width => lines.map(line => truncateToWidth(line.replaceAll("\t", "    "), width)),
        invalidate() {},
      }));
      if (watching.result) watching = undefined;
    }
  }

  function activity(ctx: ExtensionContext) {
    const active = running().length;
    pi.events.emit("jobs:activity", { active });
    refresh(ctx);
    if (!active) {
      clearInterval(ticker);
      ticker = undefined;
    } else if (ctx.mode === "tui") {
      ticker ??= setInterval(() => refresh(ctx), 1000);
    }
  }

  pi.registerTool({
    name: "job",
    label: "Background job",
    description: "Run a long, non-interactive local bash command in the background (e.g. gh pr checks --watch). " +
      "Use a foreground command, not '&'. Returns immediately. Completion delivers exit status and the last 100 lines or 8 KiB, with a full log path. " +
      "If nothing else needs doing, end your turn; completion starts a new turn automatically. Don't sleep or poll.",
    parameters: Type.Object({
      name: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$", description: "Unique session name; 'all' is reserved" }),
      command: Type.String({ minLength: 1 }),
      timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483, description: "Time limit in seconds; default none" })),
    }),
    async execute(_id, { name, command, timeout }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (delivery.closed || !ctx.hasUI) throw new Error("Jobs require a running interactive or RPC session. Use bash instead.");
      if (!pi.getActiveTools().includes("bash")) throw new Error("Jobs require the bash tool to be enabled.");
      if (name === "all" || jobs.has(name)) throw new Error(`Choose a different job name: ${name} is reserved or already used.`);
      const { shellPath, shellCommandPrefix } = pi.getSettings();
      const shell = createLocalBashOperations({ shellPath });
      dir ??= mkdtempSync(join(tmpdir(), "pi-jobs-"));
      const log = join(dir, `${jobs.size + 1}-${name}.log`);
      const job = start(shell, ctx.cwd, shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command, name, log, timeout);
      jobs.set(name, job);
      activity(ctx);
      void job.done.then(() => {
        if (delivery.closed) return;
        const result = job.result!;
        const content = [`[job ${summary(job)}]`, `Log: ${log}`, result.error && plain(result.error), tail(log)].filter(Boolean).join("\n");
        // Deliver before reporting zero so the resulting turn takes over the sleep lock.
        try {
          delivery.deliver(ctx, { customType: "job-result", content, display: true, details: { name, log, ...result } },
            result.status === "cancelled");
        } catch (error) {
          ctx.ui.notify(`Could not deliver job ${name}: ${error}`, "error");
        } finally {
          activity(ctx);
        }
      });
      return {
        content: [{ type: "text", text: `Started job ${name}. Log: ${log}. The result arrives automatically; end your turn if waiting.` }],
        details: { name, log },
      };
    },
  });

  pi.registerCommand("jobs", {
    description: "List jobs, follow output (/jobs log <name>, /jobs hide), or /jobs cancel <name|all>",
    handler: async (args, ctx) => {
      const [action, name, extra] = args.trim().split(/\s+/);
      if (!action) {
        const lines = [...jobs.values()].map(job => `${summary(job)}\n  ${job.log}`);
        ctx.ui.notify(lines.join("\n") || "No jobs in this session.", "info");
      } else if (action === "hide" && !name) {
        watching = undefined;
        ctx.ui.setWidget("jobs", undefined);
      } else if (action === "log" && name && !extra) {
        const job = jobs.get(name);
        if (!job) return ctx.ui.notify(`Unknown job: ${name}`, "warning");
        if (ctx.mode !== "tui") return ctx.ui.notify(`${summary(job)}\n${tail(job.log)}`, "info");
        watching = job;
        refresh(ctx);
      } else if (action === "cancel" && name && !extra) {
        const targets = running().filter(job => name === "all" || job.name === name);
        if (!targets.length) return ctx.ui.notify(`No matching running jobs: ${name}`, "warning");
        for (const job of targets) job.controller.abort("cancelled");
      } else {
        ctx.ui.notify("Usage: /jobs [log <name> | hide | cancel <name|all>]", "warning");
      }
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    clearInterval(ticker);
    ctx.ui.setStatus("jobs", undefined);
    ctx.ui.setWidget("jobs", undefined);
    for (const job of running()) job.controller.abort("cancelled");
    await Promise.all([...jobs.values()].map(job => job.done));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
}
