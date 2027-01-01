import { realpathSync } from "node:fs";
import type { Api, Model, SimpleStreamOptions, TranscriptContext, Usage, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commit, mark, scope, state, type Scope } from "./history.ts";
import type { review } from "./review.ts";
import { Failure, validId, type Vendor } from "./turn.ts";

export const api = "pi-native-agent";
export const labels = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" };
const policy = {
  codex: "Read-only command sandbox, no command network by default. Review one-time exceptions carefully. Native hooks and MCP may run outside that sandbox.",
  claude: "Safe/restricted mode, Read/Glob/Grep only, no interactive grants. Not an OS sandbox.",
  antigravity: "Native default permissions, NOT read-only. May write or run commands without asking. Review one-time exceptions carefully.",
};
const help = "/model harness/{codex,claude,antigravity} · /harness [reset | model <id|default>]";
const standalone = "Native agents require standalone Pi with Threads loaded, no assignment, jobs, workers or pending results.";

function selected(model?: Model<Api>) {
  if (model?.provider === "harness" && model.api === api && Object.hasOwn(labels, model.id)) return model.id as Vendor;
}

function literal(message: UserMessage, text: string) {
  const body = message.content;
  return typeof body === "string" ? body === text : body.length === 1 && body[0].type === "text" && body[0].text === text;
}

interface Permit {
  scope: Scope;
  text: string;
  stop: AbortController;
  stage: "confirming" | "input" | "prepared" | "started" | "delivered" | "ready" | "spent";
  expiry?: NodeJS.Timeout;
  signal?: AbortSignal;
  timestamp?: number;
  user?: UserMessage;
  ctx?: ExtensionContext;
  success?: { spent: string; id: string; usage?: Usage };
}

export function admission(pi: ExtensionAPI, isSubmit: (data: string) => boolean, confirm: typeof review) {
  const confirmed = new Set<string>();
  const launched = !!process.env.PI_THREADS_TOKEN; // Threads consumes this at session_start.
  let allowed: (() => boolean) | undefined;
  let permit: Permit | undefined;
  let running: Promise<void> | undefined;
  const busy = () => !!permit || !!running;
  let submitted: { text: string; vendor: Vendor; at: number; revoked?: boolean } | undefined;
  let dialog = false;
  let unsubscribe: (() => void) | undefined;
  pi.on("ui_prompt_start", () => { dialog = true; });
  pi.on("ui_prompt_end", () => { dialog = false; });
  pi.on("session_start", (_, ctx) => {
    pi.events.emit("harness:connect", { busy, bind(check: () => boolean) { allowed = check; } });
    // RPC exposes every available provider to set_model and cycle_model,
    // including while an automatic job-result turn is pending.
    if (ctx.mode === "rpc") pi.unregisterProvider("harness");
    if (ctx.mode !== "tui") return;
    // Pi labels startup arguments (even expanded @files) "interactive" too.
    // Match the editor immediately before Pi trims and clears it on submit.
    let verifyDraft: (() => void) | undefined;
    unsubscribe = ctx.ui.onTerminalInput(data => {
      verifyDraft?.(); // another key in the same terminal batch, before the editor sees it
      const vendor = selected(ctx.model);
      if (!vendor || dialog || !ctx.isIdle() || !isSubmit(data)) return;
      const text = ctx.ui.getEditorText().trim();
      if (!text || /^[!/]/.test(text)) return;
      // Pi can buffer more submissions while still "idle" in the first
      // prompt's async preflight. Keep the second one as an unsent draft.
      if (submitted || busy()) {
        ctx.ui.notify("Wait for the native turn to finish before submitting another prompt.", "warning");
        return { consume: true };
      }
      const capture = submitted = { vendor, text, at: performance.now() };
      // Enter can also accept a completion, insert a line break, or belong
      // to a selector. A real editor submission clears the draft synchronously.
      const verify = () => {
        if (verifyDraft !== verify) return;
        verifyDraft = undefined;
        if (submitted === capture && ctx.ui.getEditorText()) submitted = undefined;
      };
      verifyDraft = verify;
      queueMicrotask(verify);
    });
  });

  function clear() {
    submitted = undefined;
    const p = permit;
    permit = undefined;
    clearTimeout(p?.expiry);
    p?.stop.abort();
  }

  // isIdle() excludes user ! commands. Their bashExecution append is the
  // only completion signal exposed to extensions, even across branch changes.
  let shell: { start: number; count: number } | undefined;
  pi.on("user_bash", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    shell ??= { start: ctx.sessionManager.getEntries().length, count: 0 };
    shell.count++;
  });

  function check(ctx: ExtensionContext, vendor: Vendor) {
    if (ctx.mode !== "tui" || !ctx.hasUI || process.env.PI_SUBAGENT || /^(1|true|yes|on)$/i.test(process.env.PI_OFFLINE?.trim() ?? "")) {
      throw new Failure("Native agents require interactive Pi without --offline.");
    }
    if (!ctx.isProjectTrusted()) throw new Failure("Native agents require a trusted project. Check /trust first.");
    if (launched || process.env.PI_THREADS_TOKEN || !allowed?.() || ctx.hasPendingMessages()) throw new Failure(standalone);
    if (shell) {
      const results = ctx.sessionManager.getEntries().slice(shell.start).filter(e => e.type === "message" && e.message.role === "bashExecution");
      if (results.length < shell.count) throw new Failure("Finish the ! command first. If it failed to launch, reopen Pi.");
      shell = undefined;
    }
    const active = pi.getActiveTools();
    const all = pi.getAllTools();
    if (!["read", "bash", "edit", "write"].every(name => active.includes(name) &&
        all.find(tool => tool.name === name)?.sourceInfo.path === `builtin:${name}`)) {
      throw new Failure("Native agents require the built-in read, bash, edit and write tools enabled.");
    }
    const cwd = realpathSync(ctx.cwd);
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cwd)) throw new Failure("Cannot display this directory safely.");
    return scope(ctx.sessionManager, vendor, cwd);
  }

  function matches(p: Permit, ctx: ExtensionContext) {
    const s = p.scope;
    return !p.stop.signal.aborted && selected(ctx.model) === s.vendor && ctx.sessionManager.getSessionId() === s.session &&
      (ctx.sessionManager.getSessionFile() ?? null) === s.file && (!p.signal || ctx.signal === p.signal);
  }

  pi.on("input", async (event, ctx) => {
    const editor = event.source === "interactive" && !event.streamingBehavior ? submitted : undefined;
    if (editor) submitted = undefined;
    // The model can change while Pi or an earlier input hook (e.g. Threads
    // opening the ledger) still has this submission. Never reroute it.
    if (editor && (editor.revoked || editor.vendor !== selected(ctx.model))) {
      ctx.ui.notify("Submission cancelled: the model changed. Check /model and submit again.", "warning");
      return { action: "handled" };
    }
    if (ctx.model?.provider !== "harness") return;
    let pending: Permit | undefined;
    try {
      const vendor = selected(ctx.model);
      if (!vendor || event.source !== "interactive" || event.streamingBehavior || !ctx.isIdle() || busy()) {
        throw new Failure("Native agents accept only new interactive prompts while idle. No steering or follow-ups.");
      }
      if (event.images?.length || !event.text.trim() || event.text.trimStart().startsWith("/") || event.text.includes("\0")) {
        throw new Failure("Native agents accept literal text only. No images, templates or skills.");
      }
      const s = check(ctx, vendor);
      if (editor?.vendor !== vendor || editor.text !== event.text || performance.now() - editor.at > 5000) {
        throw new Failure("Submit the exact prompt in the Pi editor. Startup and transformed prompts are not sent.");
      }
      const p: Permit = { scope: s, text: event.text, stage: "confirming", stop: new AbortController() };
      pending = permit = p;
      const key = `${vendor}:${s.cwd}`;
      if (!confirmed.has(key)) {
        const ok = await confirm(ctx.ui, `Run ${labels[vendor]}?`, [
          `Directory: ${JSON.stringify(s.cwd)}`,
          "This CLI runs its own agent with your account, settings, tools and filesystem access. Pi tool rules do not apply.",
          policy[vendor], "Only your new text goes to the CLI; it can read files and resume its own history.",
          "Your prompt and its reply ARE shared with later Pi models in this transcript.",
        ].join("\n"), "Run agent", p.stop.signal);
        if (!ok || permit !== p || !matches(p, ctx) || !ctx.isIdle()) throw new Failure("Native turn cancelled.");
        confirmed.add(key);
      }
      p.stage = "input";
      // A later input hook can consume the prompt, or preparation can fail
      // without any agent/settlement callback. Never leave a durable grant.
      p.expiry = setTimeout(() => { if (permit === p) clear(); }, 30_000);
      p.expiry.unref();
    } catch (error) {
      if (pending && permit === pending) clear();
      const message = error instanceof Failure ? error.message : "Could not verify native agent access.";
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`Harness: ${message}\n`);
      return { action: "handled" };
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    const p = permit;
    if (!p) return;
    if (p.stage !== "input" || !matches(p, ctx) || event.messageType !== "user" || event.prompt !== p.text || event.images?.length) {
      clear();
      ctx.ui.notify("Native turn refused: expected the original, unmodified prompt.", "warning");
      return ctx.abort();
    }
    p.stage = "prepared";
  });
  pi.on("agent_start", (_, ctx) => {
    const p = permit;
    if (!p) return;
    if (p.stage !== "prepared" || !ctx.signal || ctx.signal.aborted || !matches(p, ctx)) return clear();
    p.stage = "started";
    p.signal = ctx.signal;
    clearTimeout(p.expiry);
  });
  pi.on("message_start", ({ message }, ctx) => {
    const p = permit;
    if (!p || message.role !== "user") return;
    if (p.stage !== "started" || !matches(p, ctx) || !literal(message, p.text)) return clear();
    p.stage = "delivered";
    p.timestamp = message.timestamp;
  });
  pi.on("context_with_system", ({ messages }, ctx) => {
    const p = permit;
    if (!p) return;
    // Pi clones this transcript before hooks. Its text-only user object
    // then survives convertToLlm and normalizeContext by identity. Custom
    // messages, shell output and summaries can ALSO convert to user roles.
    const user = messages.at(-1);
    if (p.stage !== "delivered" || !matches(p, ctx) || user?.role !== "user" || user.timestamp !== p.timestamp ||
        !literal(user, p.text)) return clear();
    p.stage = "ready";
    p.user = user;
    p.ctx = ctx;
  });
  pi.on("agent_settled", ({ aborted }, ctx) => {
    const p = permit;
    if (!p) return;
    try {
      if (p.success && !aborted && !p.signal?.aborted && !p.stop.signal.aborted && selected(ctx.model) === p.scope.vendor) {
        commit(pi, ctx.sessionManager, p.scope, p.success.spent, p.success.id);
        // Native usage describes a different history. Pi treats any nonzero
        // assistant usage as a measurement of its own transcript for compaction.
        if (p.success.usage) {
          try {
            pi.appendUsage({ kind: "native_agent", provider: "harness", model: p.scope.vendor, usage: p.success.usage });
          } catch { ctx.ui.notify("Could not save native token counts.", "warning"); }
        }
      }
    } catch {
      ctx.ui.notify("Could not save the native session. The next turn starts fresh.", "warning");
    } finally { clear(); }
  });
  // Pi clamps thinking before model_select and has no pre-switch veto.
  // Restore both fields so pending deliveries still have a working model.
  let clamped: ExtensionContext["thinkingLevel"];
  pi.on("thinking_level_select", ({ previousLevel }, ctx) => {
    clamped = selected(ctx.model) ? previousLevel : undefined;
  });
  pi.on("model_select", async ({ model, previousModel, source }, ctx) => {
    const previousLevel = clamped ?? ctx.thinkingLevel;
    clamped = undefined;
    if (submitted) submitted.revoked = true;
    if (permit?.stage === "input" && ctx.isIdle()) {
      // During input/auth preflight Pi still reports idle; abort() would
      // do nothing. Keep the revoked grant until before_agent_start so
      // the new provider can't accidentally receive this submission.
      permit.stop.abort();
    } else if (busy()) {
      clear();
      if (!ctx.isIdle()) ctx.abort();
    }
    if (source === "restore" || !selected(model) || !previousModel || selected(previousModel) ||
        ctx.mode !== "tui" || (ctx.isIdle() && !ctx.hasPendingMessages() && allowed?.())) return;
    let restored = false;
    try {
      restored = await pi.setModel(previousModel);
      if (restored && previousLevel !== undefined) pi.setThinkingLevel(previousLevel);
    } catch { /* Report the failure below rather than silently switching. */ }
    ctx.ui.notify(restored
      ? `Native agents require idle standalone Pi. Kept ${previousModel.provider}/${previousModel.id}.`
      : "Native agents unavailable. Could not restore the previous model; select a regular Pi model.", "warning");
  });
  pi.on("session_before_tree", ({ preparation }, ctx) => {
    if (!busy() && !(selected(ctx.model) && preparation.userWantsSummary)) return;
    ctx.ui.notify("Finish the native turn and navigate without a summary, or select a regular Pi model.", "warning");
    return { cancel: true };
  });
  pi.on("session_before_compact", (_, ctx) => {
    if (!selected(ctx.model)) return;
    ctx.ui.notify("Select a regular Pi model to compact this transcript.", "warning");
    return { cancel: true };
  });
  pi.on("cache_warming_decision", (_, ctx) => selected(ctx.model) ? { action: "stop" } : undefined);
  pi.on("session_before_switch", clear);
  pi.on("session_before_fork", clear);
  pi.on("session_shutdown", async () => {
    unsubscribe?.();
    allowed = undefined;
    clear();
    await running;
  });

  pi.registerCommand("harness", {
    description: "Native agent status, reset or model selection",
    async handler(args, ctx) {
      const vendor = selected(ctx.model);
      if (!vendor) return ctx.ui.notify(help, "info");
      const s = scope(ctx.sessionManager, vendor, realpathSync(ctx.cwd));
      const current = state(ctx.sessionManager, s);
      if (!args.trim()) return ctx.ui.notify(`${labels[vendor]} · ${current.model ?? "CLI default"} · ${busy() ? "busy" : current.resume ? "resume" : "fresh"}\n${help}`, "info");
      if (ctx.mode !== "tui" || busy() || !ctx.isIdle()) return ctx.ui.notify("Use /harness while idle in the terminal.", "warning");
      if (!allowed?.()) return ctx.ui.notify(standalone, "warning");
      const [action, id, extra] = args.trim().split(/\s+/);
      if (extra || !(action === "reset" && !id || action === "model" && validId(id))) return ctx.ui.notify(help, "warning");
      const model = action === "reset" ? current.model : id === "default" ? undefined : id;
      mark(pi, ctx.sessionManager, s, "reset", model);
      ctx.ui.notify(`${labels[vendor]} · ${model ?? "CLI default"} · fresh next turn`, "info");
    },
  });

  // There is deliberately no fallback to "last user text". Even a direct
  // stream in this same session must match the exact turn and request.
  return function take(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
    const p = permit;
    if (!p || p.stage !== "ready" || !p.ctx || !p.signal || p.signal.aborted || p.signal !== options?.signal ||
        p.scope.session !== options.sessionId || selected(model) !== p.scope.vendor || !matches(p, p.ctx) ||
        !p.user || p.user.role !== "user" || p.user.timestamp !== p.timestamp ||
        context.messages.at(-1) !== p.user || !literal(p.user, p.text)) return;
    p.stage = "spent"; // no await before exchange
    const ctx = p.ctx;
    const signal = AbortSignal.any([p.signal, p.stop.signal]);
    return {
      ctx, signal, text: p.text, vendor: p.scope.vendor, cwd: p.scope.cwd,
      begin() {
        signal.throwIfAborted();
        const s = p.scope;
        if (!matches(p, ctx) || check(ctx, s.vendor).cwd !== s.cwd) throw new Failure("Native agent access changed.");
        const current = state(ctx.sessionManager, s);
        const spent = mark(pi, ctx.sessionManager, s, "spent", current.model);
        if (current.fresh) ctx.ui.notify(`${labels[s.vendor]} starts fresh: ${current.fresh}.`, "info");
        return { ...current, spent };
      },
      complete(spent: string, id: string, usage?: Usage) { p.success = { spent, id, usage }; },
      track(work: Promise<void>) { running = work.finally(() => { running = undefined; }); },
    };
  };
}
