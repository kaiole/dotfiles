import { realpathSync } from "node:fs";
import type { Api, Model, SimpleStreamOptions, TranscriptContext, Usage, UserMessage } from "@earendil-works/pi-ai";
import type { CustomEditor, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { discover, type Capability } from "./catalog.ts";
import { commit, configure, mark, scope, state, type Scope, type State } from "./history.ts";
import type { review } from "./review.ts";
import { change, codexFooter, codexHelp, completions, cycleEffort, readModels, summary, type Controls } from "./settings.ts";
import { Failure, validId, type CodexInfo, type Vendor } from "./turn.ts";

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

// Pi reserves app.thinking.cycle. Use the editor's action dispatch so remaps,
// browse, selectors and split-editor's lock keep their normal precedence.
function bindCycle(tui: TUI, ctx: ExtensionContext, cycle: () => void) {
  // Both 1.12 renderers expose this public TuiBase method, but the narrower
  // extension TUI type doesn't. Leave unfamiliar editors alone.
  const screen = tui as TUI & { getFocusedComponent?(): CustomEditor | null };
  const editor = screen.getFocusedComponent?.();
  if (!(editor?.actionHandlers instanceof Map) || typeof editor.onAction !== "function" ||
      typeof editor.isShowingAutocomplete !== "function") return;
  const action = "app.thinking.cycle";
  const previous = editor.actionHandlers.get(action);
  if (!previous) return;
  const handler = () => {
    if (selected(ctx.model) !== "codex") return previous();
    if (tui.hasOverlay() || screen.getFocusedComponent?.() !== editor || editor.isShowingAutocomplete()) return;
    return cycle();
  };
  editor.onAction(action, handler);
  return () => {
    if (editor.actionHandlers.get(action) === handler) editor.onAction(action, previous);
  };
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
  admitted?: Readonly<State>;
  progress?: string;
  info?: CodexInfo;
  success?: { spent: string; id: string; usage?: Usage; info?: CodexInfo };
}

export function admission(pi: ExtensionAPI, isSubmit: (data: string) => boolean, confirm: typeof review,
  isCancel: (data: string) => boolean = () => false, list = discover) {
  const confirmed = new Set<string>();
  const launched = !!process.env.PI_THREADS_TOKEN; // Threads consumes this at session_start.
  let allowed: (() => boolean) | undefined;
  let permit: Permit | undefined;
  let running: Promise<void> | undefined;
  let configuring: AbortController | undefined, probing: Promise<Capability[]> | undefined;
  let renderLookup: (() => void) | undefined;
  let command: { text: string; at: number } | undefined;
  let catalog: Capability[] = [], nativeCodex = false;
  let observed: { id: string; info?: CodexInfo; explicitEffort: boolean } | undefined;
  const last = (current: State) => observed && observed.id === current.resume ? observed.info : undefined;
  const busy = () => !!permit || !!running || !!configuring;
  let submitted: { text: string; vendor: Vendor; at: number; revoked?: boolean } | undefined;
  let dialog = false;
  let unsubscribe: (() => void) | undefined;
  // A resume reports settings before usage (and sometimes no usage at all).
  // Keep measurements and validated efforts in memory for this exact thread
  // and model only. Never pair a new count with the previous call's window.
  function withPrior(current: State | undefined, info: CodexInfo | undefined) {
    const prior = current && last(current);
    if (!info?.model || prior?.model !== info.model) return info;
    const call = info.last == null && info.window == null ? prior : info;
    return { ...info, last: call.last, window: call.window, limits: info.limits ?? prior.limits,
      efforts: info.efforts ?? prior.efforts };
  }

  function displayed(current: State) {
    const info = last(current);
    // After clearing an override, its readback isn't the inherited effort.
    return observed?.explicitEffort && info ? { ...info, effort: undefined } : info;
  }

  function refresh(ctx: ExtensionContext) {
    if (ctx.mode !== "tui") return;
    nativeCodex = selected(ctx.model) === "codex";
    if (nativeCodex) {
      try {
        const current = state(ctx.sessionManager, scope(ctx.sessionManager, "codex", realpathSync(ctx.cwd)));
        return pi.events.emit("harness:codex", codexFooter(current, displayed(current), ctx.modelRegistry));
      } catch { /* Never leave the previous branch's settings on screen. */ }
    } else catalog = [];
    pi.events.emit("harness:codex", undefined);
  }
  pi.on("session_tree", (_, ctx) => { command = undefined; refresh(ctx); });
  pi.on("ui_prompt_start", () => { dialog = true; });
  pi.on("ui_prompt_end", () => { dialog = false; });
  pi.on("session_start", (_, ctx) => {
    pi.events.emit("harness:connect", {
      busy: () => busy() || !!submitted || !!command,
      bind(check: () => boolean) { allowed = check; },
    });
    // RPC exposes every available provider to set_model and cycle_model,
    // including while an automatic job-result turn is pending.
    if (ctx.mode === "rpc") pi.unregisterProvider("harness");
    if (ctx.mode !== "tui") return;
    refresh(ctx);
    ctx.ui.setWidget("harness-effort", (tui, theme) => {
      const unbind = bindCycle(tui, ctx, () => controls(ctx, "cycle"));
      renderLookup = () => tui.requestRender();
      return {
        render(width) {
          return probing && nativeCodex ? [theme.fg("dim", "Reading Codex models… Esc cancels".slice(0, width))] : [];
        },
        invalidate() {},
        dispose() {
          renderLookup = undefined;
          unbind?.();
        },
      };
    }, { placement: "belowEditor" });
    // Pi labels startup arguments (even expanded @files) "interactive" too.
    // Match the editor immediately before Pi trims and clears it on submit.
    let verifyDraft: (() => void) | undefined;
    unsubscribe = ctx.ui.onTerminalInput(data => {
      verifyDraft?.(); // another key in the same terminal batch, before the editor sees it
      if (probing && !dialog && isCancel(data)) {
        configuring?.abort();
        return { consume: true };
      }
      const vendor = selected(ctx.model);
      if (!vendor || dialog || !ctx.isIdle() || !isSubmit(data)) return;
      const text = ctx.ui.getEditorText().trim();
      if (command && performance.now() - command.at > 5000) command = undefined;
      if (!text || text.startsWith("!")) return;
      const slash = text.startsWith("/");
      if (slash && (vendor !== "codex" || !/^\/(?:harness|fast)(?: |$)/.test(text))) return;
      // Pi can buffer more submissions while still "idle" in the first
      // prompt's async preflight. Keep the second one as an unsent draft.
      if (submitted || command || busy()) {
        ctx.ui.notify("Wait for the native turn or command to finish before submitting again.", "warning");
        return { consume: true };
      }
      // Commands bypass "input" and have no source field. A slash capture
      // can authorize a command only, never a native prompt.
      const capture = { vendor, text, at: performance.now() };
      if (slash) command = capture;
      else submitted = capture;
      // Enter can also accept a completion, insert a line break, or belong
      // to a selector. A real editor submission clears the draft synchronously.
      const verify = () => {
        if (verifyDraft !== verify) return;
        verifyDraft = undefined;
        if (ctx.ui.getEditorText()) {
          if (submitted === capture) submitted = undefined;
          if (command === capture) command = undefined;
        }
      };
      verifyDraft = verify;
      queueMicrotask(verify);
    });
  });

  function clear() {
    command = undefined;
    configuring?.abort();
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
      ctx.ui.notify("Submission cancelled: the model changed or a session switch was requested. Check /model and submit again.", "warning");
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
      const leaf = ctx.sessionManager.getLeafId();
      if (vendor === "codex") {
        p.admitted = Object.freeze(state(ctx.sessionManager, s));
      }
      pending = permit = p;
      const key = `${vendor}:${s.cwd}`;
      if (!confirmed.has(key)) {
        const ok = await confirm(ctx.ui, `Run ${labels[vendor]}?`, [
          `Directory: ${JSON.stringify(s.cwd)}`,
          "This CLI runs its own agent with your account, settings, tools and filesystem access. Pi tool rules do not apply.",
          policy[vendor], "Only your new text goes to the CLI; it can read files and resume its own history.",
          "Your prompt and its reply ARE shared with later Pi models in this transcript.",
        ].join("\n"), "Run agent", p.stop.signal);
        if (!ok || permit !== p || !matches(p, ctx) || !ctx.isIdle() || ctx.sessionManager.getLeafId() !== leaf ||
            check(ctx, vendor).cwd !== s.cwd) throw new Failure("Native turn cancelled.");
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
    // An unsolicited continuation can invalidate a permit after spending.
    if (!p) {
      if (nativeCodex) refresh(ctx);
      return;
    }
    try {
      if (p.success && !aborted && !p.signal?.aborted && !p.stop.signal.aborted && selected(ctx.model) === p.scope.vendor) {
        commit(pi, ctx.sessionManager, p.scope, p.success.spent, p.success.id, {
          loadedModel: p.success.info?.model, stickyEffort: p.admitted?.codex?.effort ? true : undefined,
        });
        if (p.scope.vendor === "codex") {
          observed = { id: p.success.id, info: withPrior(p.admitted, p.success.info), explicitEffort: !!p.admitted?.codex?.effort };
        }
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
    } finally { clear(); refresh(ctx); }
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
    command = undefined;
    configuring?.abort();
    refresh(ctx);
    if (submitted) submitted.revoked = true;
    if (permit?.stage === "input" && ctx.isIdle()) {
      // During input/auth preflight Pi still reports idle; abort() would
      // do nothing. Keep the revoked grant until before_agent_start so
      // the new provider can't accidentally receive this submission.
      permit.stop.abort();
    } else if (permit || running) {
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
    if (!busy() && !submitted && !command && !(selected(ctx.model) && preparation.userWantsSummary)) return;
    ctx.ui.notify("Finish the native turn and navigate without a summary, or select a regular Pi model.", "warning");
    return { cancel: true };
  });
  pi.on("session_before_compact", (_, ctx) => {
    if (!selected(ctx.model)) return;
    ctx.ui.notify("Select a regular Pi model to compact this transcript.", "warning");
    return { cancel: true };
  });
  pi.on("cache_warming_decision", (_, ctx) => selected(ctx.model) ? { action: "stop" } : undefined);
  function beforeTransition() {
    // Another handler may veto the transition, or Pi may fail to open
    // the target. Keep the rejection guard until this input is consumed,
    // even if the user subsequently switches to a regular provider.
    if (submitted || permit?.stage === "input") {
      if (submitted) submitted.revoked = true;
      permit?.stop.abort();
      return { cancel: true };
    }
    clear();
  }
  pi.on("session_before_switch", beforeTransition);
  pi.on("session_before_fork", beforeTransition);
  pi.on("session_shutdown", async (_, ctx) => {
    unsubscribe?.();
    allowed = undefined;
    clear();
    if (ctx.mode === "tui") {
      ctx.ui.setWidget("harness-effort", undefined);
      pi.events.emit("harness:codex", undefined);
    }
    await Promise.allSettled([running, probing]);
  });

  async function controls(ctx: ExtensionContext, source: "harness" | "fast" | "cycle", args = "") {
    const cycling = source === "cycle";
    const vendor = selected(ctx.model);
    // A key press must never spend a buffered slash command's capture.
    if (cycling && (vendor !== "codex" || command || submitted || busy() || !ctx.isIdle() || dialog)) return;
    const editor = command;
    command = undefined;
    if (source === "fast" && vendor !== "codex") return ctx.ui.notify("Use /model harness/codex first. /fast only changes native Codex.", "info");
    if (!vendor) return ctx.ui.notify(help, "info");
    const sm = ctx.sessionManager;
    const input = source === "fast" ? `fast ${args}`.trim() : args.trim();
    let lock: AbortController | undefined;
    try {
      if (!cycling && (!input || input === "status" || input === "help")) {
        const current = (vendor === "codex" && permit?.admitted) || state(sm, scope(sm, vendor, realpathSync(ctx.cwd)));
        if (vendor === "codex") {
          const activity = permit?.progress ? `\n${permit.progress}` : "";
          const details = summary(current, permit?.info ?? last(current));
          return ctx.ui.notify(`${busy() ? "Busy · " : ""}${details}${activity}\n${codexHelp}`, "info");
        }
        return ctx.ui.notify(`${labels[vendor]} · ${current.model ?? "CLI default"} · ${busy() ? "busy" : current.resume ? "resume" : "fresh"}\n${help}`, "info");
      }
      if (ctx.mode !== "tui" || busy() || submitted || !ctx.isIdle() || dialog) {
        throw new Failure("Use /harness while idle in the terminal.");
      }
      if (!allowed?.()) throw new Failure(standalone);
      if (vendor !== "codex") {
        const [action, id, extra] = input.split(/\s+/);
        if (extra || !(action === "reset" && !id || action === "model" && validId(id))) throw new Failure(help);
        const s = scope(sm, vendor, realpathSync(ctx.cwd));
        const model = action === "reset" ? state(sm, s).model : id === "default" ? undefined : id;
        mark(pi, sm, s, "reset", model);
        return ctx.ui.notify(`${labels[vendor]} · ${model ?? "CLI default"} · fresh next turn`, "info");
      }
      const s = check(ctx, vendor);
      const typed = `/${source} ${args}`.trim();
      if (!cycling && (!editor || editor.text !== typed || performance.now() - editor.at > 5000)) {
        throw new Failure("Submit the exact Codex command in the Pi editor. Startup commands cannot change settings.");
      }
      const current = state(sm, s), leaf = sm.getLeafId();
      const stop = lock = configuring = new AbortController();
      const verify = () => {
        stop.signal.throwIfAborted();
        if (configuring !== stop || submitted || permit || running || !ctx.isIdle() || selected(ctx.model) !== "codex" ||
            sm.getSessionId() !== s.session || (sm.getSessionFile() ?? null) !== s.file || sm.getLeafId() !== leaf ||
            check(ctx, "codex").cwd !== s.cwd) throw new Failure("Session or access changed. Open Codex settings again.");
      };
      const control: Controls = {
        ui: ctx.ui, signal: stop.signal, confirm, cwd: s.cwd, verify,
        async probe() {
          try {
            probing = list(s.cwd, stop.signal);
            renderLookup?.();
            const items = await probing;
            verify();
            catalog = items;
            return items;
          } finally { probing = undefined; renderLookup?.(); }
        },
      };
      let result;
      if (cycling) {
        const info = displayed(current);
        if (!info?.efforts && !catalog.length && !(await readModels(control, true))) return;
        // Keep cached presses synchronous, even when several keys arrive together.
        result = cycleEffort(current, info, catalog);
      } else result = await change(current, input, control);
      verify();
      if (!result) return;
      try { configure(pi, sm, s, result.model, result.options, result.reset); }
      finally { refresh(ctx); }
      if (current.resume && /^model\s/.test(input)) {
        // Even reselecting the same ID resets history without changing the footer.
        ctx.ui.notify("Model selection starts a new conversation on the next message.", "warning");
      } else if (current.stickyEffort && !result.options.effort && result.model === current.model) {
        ctx.ui.notify("Starting fresh to restore the default effort.", "info");
      }
    } catch (error) {
      if (!lock?.signal.aborted) ctx.ui.notify(error instanceof Failure ? error.message : "Could not verify Codex settings.", "warning");
    } finally {
      if (lock && configuring === lock) configuring = undefined;
    }
  }
  pi.registerCommand("harness", {
    description: "Status, reset, model · Codex settings, effort and Fast",
    getArgumentCompletions: prefix => completions(prefix, nativeCodex, catalog),
    handler: (args, ctx) => controls(ctx, "harness", args),
  });
  pi.registerCommand("fast", {
    description: "Speed · on (may cost more), off (Standard), default (inherit)",
    getArgumentCompletions: prefix => completions(prefix, nativeCodex, catalog, true),
    handler: (args, ctx) => controls(ctx, "fast", args),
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
        const live = state(ctx.sessionManager, s);
        const current = p.admitted ?? live;
        if (current.model !== live.model || current.resume !== live.resume || current.loadedModel !== live.loadedModel ||
            current.codex?.speed !== live.codex?.speed ||
            current.codex?.effort !== live.codex?.effort) throw new Failure("Codex settings changed. Submit again.");
        const spent = mark(pi, ctx.sessionManager, s, "spent", current.model);
        if (current.fresh && s.vendor !== "codex") ctx.ui.notify(`${labels[s.vendor]} starts fresh: ${current.fresh}.`, "info");
        else if (current.fresh && current.fresh !== "reset") ctx.ui.notify(`Starting without prior context: ${current.fresh}.`, "warning");
        return { ...current, spent };
      },
      progress(label: string) { p.progress = label; },
      onCodexInfo(info: CodexInfo) {
        // The saved checkpoint is already spent. Display the admitted choices
        // and live readback, but don't save either as a new checkpoint here.
        if (permit !== p || !p.admitted || signal.aborted || !matches(p, ctx)) return;
        p.info = withPrior(p.admitted, info);
        pi.events.emit("harness:codex", codexFooter(p.admitted, p.info, ctx.modelRegistry));
      },
      complete(spent: string, id: string, usage?: Usage, info?: CodexInfo) { p.success = { spent, id, usage, info }; },
      track(work: Promise<void>) { running = work.finally(() => { running = undefined; }); },
    };
  };
}
