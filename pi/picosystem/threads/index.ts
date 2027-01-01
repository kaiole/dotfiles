import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, getPackageDir, stripFrontmatter, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { resolveSelection } from "../delegate/src/selection.ts";
import type { WorkerLink } from "../workers.ts";
import { Conversation } from "./conversation.ts";
import { MAIL, routingProblem } from "./mail.ts";
import { database, Member } from "./member.ts";
import { canPruneWorkers, check, retryBusy, Store } from "./store.ts";
import { registerTools } from "./tools.ts";
import { registerCommand } from "./ui.ts";
import { registerSides } from "./side-commands.ts";
import { sideHistory } from "./sides.ts";

// Print mode has no shutdown hook or pre-command veto. Only terminate
// the standalone Pi CLI, never a process embedding the SDK.
function standalone() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) return false;
  const cli = realpathSync(entry);
  return ["dist/cli.js", "dist/bundle/cli.js"].some(path => cli === join(getPackageDir(), path));
}

function threadHistory(entry: SessionEntry) {
  if (entry.type === "custom_message") return entry.customType === "thread-mail" || entry.customType === "thread-next";
  if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
  const { toolName, details } = entry.message;
  // Only a known standalone preview is safe to ignore on fork. Keep legacy
  // and coordinated status results subject to the normal ownership checks.
  if (toolName === "thread_status" && (details as { standaloneReview?: boolean })?.standaloneReview === true) return false;
  return toolName.startsWith("thread_") || !!(details as { threadWorker?: string })?.threadWorker;
}

export default function threads(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT === "1") return;
  let current: Member | undefined;
  const conversation = new Conversation();
  let standaloneWorkers = false;
  let link: WorkerLink | undefined;
  let jobsPending: (() => boolean) | undefined;
  let nativeBusy: (() => boolean) | undefined;
  let started = false;
  let admitting = 0;
  let disabled = false;
  let inherited = false;
  let unavailable = false;
  const dir = getAgentDir();
  const path = database(dir);

  function checkJobs() {
    check(!nativeBusy?.(), "Finish the native agent turn before using Threads.");
    check(!jobsPending?.(), "Finish or cancel standalone jobs and receive their results before using Threads.");
  }

  function registered(ctx: ExtensionContext) {
    check(!unavailable, "Thread ledger unavailable. Repair it before retrying in a fresh Pi.");
    check(!disabled && ctx.mode === "tui" && ctx.sessionManager.getSessionFile(),
      "Threads require interactive Pi with a saved session. Run /immortalize in qpi.");
    return current;
  }

  function member(ctx: ExtensionContext) {
    const existing = registered(ctx);
    if (existing) return existing;
    checkJobs(); // Also covers a side note claiming its first writer.
    check(ctx.model?.provider !== "harness", "Select a regular Pi model before registering with Threads.");
    const db = new Store(path);
    try { current = new Member(pi, ctx, db, dir); }
    catch (error) { db.close(); throw error; }
    current.standaloneWorkers = standaloneWorkers;
    current.link = link;
    return current;
  }

  // Ordinary sessions need no owner, background resources or database
  // creation. Check again on input in case another TUI registered it since.
  async function attach(ctx: ExtensionContext, token?: string) {
    const file = ctx.sessionManager.getSessionFile();
    if (current || unavailable || disabled || !file) return;
    if (!token && !existsSync(path)) return;
    let db: Store | undefined;
    // A fork has a new session ID, but copies invocation IDs verbatim. It
    // needs the projection hooks even before it gets its own assignment.
    let coordinated = !!token || inherited;
    admitting++;
    try {
      const ledger = db = await retryBusy(() => new Store(path));
      const id = ctx.sessionManager.getSessionId();
      coordinated ||= !!await retryBusy(() => ledger.thread(id));
      if (!coordinated) return;
      checkJobs();
      check(ctx.mode === "tui", "Registered thread sessions require interactive Pi; use /threads open.");
      // A pane can start while its owner is retrying the registration write.
      if (token) for (let tries = 0; tries < 180; tries++) {
        const r = await retryBusy(() => ledger.runtime(id));
        if (!r || r.token !== token || r.pane) break;
        await delay(100);
      }
      const args = !token && standalone() ? process.argv.slice(2) : [];
      current = await retryBusy(() => new Member(pi, ctx, ledger, dir, token, args));
      current.standaloneWorkers = standaloneWorkers;
      current.link = link;
      const attached = current;
      const job = await retryBusy(() => attached.current());
      if (job?.state === "interrupted") current.warn(`${job.outcome}; inspect /threads show .`);
    } catch (error) {
      // A corrupt ledger must not take down an unrelated fresh Pi. Fail
      // closed on an actual launch, a registered ID or a preexisting file.
      if (!coordinated && !existsSync(file) && !ctx.sessionManager.getEntries().some(e =>
        e.type === "custom_message" || (e.type === "message" && e.message.role === "user"))) {
        unavailable = true;
        ctx.ui.notify(`Threads unavailable: ${error}`, "warning");
        return;
      }
      disabled = true;
      if (ctx.hasUI) ctx.ui.notify(`Threads: ${error}`, "error");
      else {
        // Slash commands can append to the session before "input" fires.
        if ((ctx.mode === "print" || ctx.mode === "json") && standalone()) {
          writeSync(2, `Threads: ${error}\n`);
          process.exit(1);
        }
        console.error(`Threads: ${error}`);
      }
      // Pi itself writes to the open file. Don't leave a second TUI running.
      ctx.shutdown();
    } finally {
      admitting--;
      if (!current) db?.close();
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    if (sideHistory(dir, ctx.sessionManager)) {
      disabled = true;
      const error = "Side chats require the read-only launcher. Reopen with /sides ID.";
      if (ctx.hasUI) ctx.ui.notify(error, "error");
      writeSync(2, error + "\n");
      if (standalone() && !ctx.hasUI) process.exit(1);
      return ctx.shutdown();
    }
    const token = process.env.PI_THREADS_TOKEN;
    delete process.env.PI_THREADS_TOKEN;
    inherited = !!ctx.sessionManager.getHeader()?.parentSession && ctx.sessionManager.getEntries().some(threadHistory);
    await attach(ctx, token);
    started = true;
    if (inherited && !disabled && !current?.current()) {
      ctx.ui.notify("Fork has no thread authority. Set a new directive with /threads scope before delegating.", "warning");
    }
  });
  pi.on("input", async (event, ctx) => {
    // Never let a delayed native steer escape to a regular model if the run
    // is aborted or switched while opening the ledger.
    if (ctx.model?.provider === "harness" && event.streamingBehavior) {
      ctx.ui.notify("Native agents do not accept steering or follow-ups.", "warning");
      return { action: "handled" };
    }
    await attach(ctx);
    if (disabled) return { action: "handled" };
    // Native turns never confer thread authority, even if input is refused.
    if (ctx.model?.provider === "harness") {
      conversation.input();
      return;
    }
    const m = current;
    if (m) {
      try {
        await m.input(event.source === "interactive" ? event.streamingBehavior ? "queued" : "prompt" : undefined);
      } catch (error) {
        m.warn(String(error));
        return { action: "handled" };
      }
    }
    // A queued steer/follow-up may be withdrawn without ever being sent.
    // Don't let it replace the initiating directive, even before registration.
    if (!event.streamingBehavior) {
      conversation.input(ctx.mode === "tui" && event.source === "interactive" && !m?.assigned && !inherited
        ? event.text : undefined);
    }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType === "user") current?.promptStarting();
    conversation.start(event.messageType === "user" ? event.prompt : undefined,
      () => stripFrontmatter(readFileSync(new URL("../../prompts/go.md", import.meta.url), "utf8")));
    if (event.messageType !== "custom" || event.message.customType !== MAIL) return;
    const m = current;
    await m?.prepareBrief(async ({ model, thinking }) => {
      // Switching models can reset effort. Resolve both before changing either.
      const selected = resolveSelection(ctx, { model, thinking });
      if (ctx.model?.provider !== selected.model.provider || ctx.model.id !== selected.model.id) {
        const unsafe = routingProblem(m.db, ctx, selected.model.api);
        if (unsafe) throw new Error(unsafe);
        check(await pi.setModel(selected.model), `No credentials for ${model}`);
      }
      pi.setThinkingLevel(selected.thinking);
    });
  });
  pi.on("user_bash", async (_event, ctx) => {
    await attach(ctx);
    if (disabled) return { result: { output: "No session ownership", exitCode: 1, cancelled: true, truncated: false } };
    // Veto before the side receiver records a pending shell. Even a
    // synthetic cancellation would append a deferred bash result and break
    // the native turn's checkpoint.
    if (nativeBusy?.()) throw new Error("Finish the native agent turn before running a shell command.");
    const m = current;
    try { await m?.input("shell"); }
    catch (error) { return { result: { output: String(error), exitCode: 1, cancelled: true, truncated: false } }; }
  });
  pi.on("agent_start", async (_event, ctx) => {
    if (!current) await attach(ctx);
    if (disabled) return ctx.abort();
    const m = current;
    try { if (m) await m.guard(() => m.begin(), ctx.signal); }
    catch (error) {
      if (m) m.abort(ctx);
      else ctx.abort();
      current?.warn(`Cannot register this turn: ${error}`);
    }
  });
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role === "assistant") conversation.assistant();
    if (message.role === "user") {
      const body = typeof message.content === "string" ? message.content : message.content.find(c => c.type === "text")?.text;
      conversation.delivered(pi, ctx.sessionManager, body);
    }
    if (message.role === "user" || message.role === "custom") current?.clear();
  });
  // Pi can omit the failed attempt before either retry backoff or
  // overflow recovery. Only a retryable error can mean a cancelled backoff.
  pi.on("agent_end", ({ messages }, ctx) => {
    if (!current) return;
    const last = messages.findLast(m => m.role === "assistant");
    const retryable = last?.stopReason === "error" && isRetryableAssistantError(last) &&
      !isContextOverflow(last, ctx.modelRegistry.find(last.provider, last.model)?.contextWindow ?? ctx.model?.contextWindow ?? 0);
    current.attemptEnded(last?.stopReason, retryable ? data => matchesKey(data, "escape") && !isKeyRelease(data) : undefined);
  });
  pi.on("agent_settled", ({ aborted }) => {
    conversation.reset();
    return current?.finish(aborted);
  });
  pi.on("ui_prompt_start", () => { if (current) current.dialog = true; });
  pi.on("ui_prompt_end", () => { if (current) current.dialog = false; });
  pi.on("session_compact", () => { if (current) current.compacting = false; });
  pi.on("session_compact_failed", () => { if (current) current.compacting = false; });
  pi.on("session_info_changed", async ({ name }) => {
    const m = current;
    if (m && name) await retryBusy(() => m.write(db => { db.run("UPDATE threads SET name=? WHERE id=?", name, m.id); }));
  });
  pi.on("session_tree", () => { conversation.reset(); });
  pi.on("tool_call", async (event, ctx) => {
    if (disabled) return { block: true, reason: "No session ownership", terminate: true };
    const m = current;
    if (!m) return;
    try {
      const denial = await m.guard(() => m.beforeTool(event.toolName, event.input, event.parentToolCallId), ctx.signal);
      if (denial) return { block: true, reason: denial };
      if (m.assigned && !link && (event.toolName === "subagent" || event.toolName === "subagent_continue")) {
        return { block: true, reason: "Delegate is not connected to Threads. Start a fresh Pi with both extensions." };
      }
    } catch (error) {
      m.warn(String(error));
      return { block: true, reason: String(error), terminate: true };
    }
  });
  // Jobs have no assignment lease. Registration itself (even between
  // assignments) and retries before the claim commits both exclude them.
  const standaloneReady = () => started && !disabled && !unavailable && !inherited && !current && !admitting;
  const disconnectNative = pi.events.on("harness:connect", data => {
    const native = data as { busy(): boolean; bind(allowed: () => boolean): void };
    nativeBusy = native.busy;
    native.bind(() => standaloneReady() && !standaloneWorkers && !link?.pending() && !jobsPending?.() &&
      !pi.getAllTools().some(tool => (tool.name === "subagent" && !link) || (tool.name === "job" && !jobsPending)));
  });
  const disconnectJobs = pi.events.on("jobs:connect", data => {
    const jobs = data as { pending(): boolean; bind(allowed: () => boolean): void };
    jobsPending = jobs.pending;
    jobs.bind(() => standaloneReady() && !nativeBusy?.());
  });
  const disconnect = pi.events.on("delegate:connect", data => {
    link = data as WorkerLink;
    link.binding = () => {
      check(!nativeBusy?.(), "Finish the native agent turn before starting a worker.");
      return current?.binding();
    };
    link.canPrune = (thread, workers) => canPruneWorkers(path, thread, workers);
    link.closing = () => current?.stopWorkers();
    if (current) current.link = link;
  });
  const off = pi.events.on("delegate:activity", data => {
    const { active, queued, managed = 0 } = data as { active: number; queued: number; managed?: number };
    standaloneWorkers = active + queued > managed;
    if (current) current.standaloneWorkers = standaloneWorkers;
  });
  pi.on("session_shutdown", () => {
    disabled = true;
    off();
    disconnectNative();
    disconnectJobs();
    disconnect();
    return current?.shutdown();
  });
  // Only registration needs to reserve admission against standalone jobs.
  async function acquire(ctx: ExtensionContext) {
    admitting++;
    try { return await retryBusy(() => member(ctx), ctx.signal); }
    finally { admitting--; }
  }
  registerTools(pi, acquire, registered, conversation);
  registerCommand(pi, acquire);
  registerSides(pi, dir, () => {
    check(!disabled, "No session ownership");
    return current;
  }, member);
}
