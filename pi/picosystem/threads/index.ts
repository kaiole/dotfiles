import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, getPackageDir, stripFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Conversation } from "./conversation.ts";
import { database, Member } from "./member.ts";
import { check, retryBusy, Store } from "./store.ts";
import { registerTools } from "./tools.ts";
import { registerCommand } from "./ui.ts";
import { interrupt } from "./work.ts";

// Print mode has no shutdown hook or pre-command veto. Only terminate
// the standalone Pi CLI, never a process embedding the SDK.
function standalone() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) return false;
  const cli = realpathSync(entry);
  return ["dist/cli.js", "dist/bundle/cli.js"].some(path => cli === join(getPackageDir(), path));
}

export default function threads(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT === "1") return;
  let current: Member | undefined;
  const conversation = new Conversation();
  let workers = false;
  let disabled = false;
  let inherited = false;
  let unavailable = false;
  const dir = getAgentDir();
  const path = database(dir);

  function member(ctx: ExtensionContext) {
    check(!unavailable, "Thread ledger unavailable. Repair it before retrying in a fresh Pi.");
    check(!disabled && ctx.mode === "tui" && ctx.sessionManager.getSessionFile(),
      "Threads require interactive Pi with a saved session. Run /immortalize in qpi.");
    if (!current) {
      const db = new Store(path);
      try { current = new Member(pi, ctx, db, dir); }
      catch (error) { db.close(); throw error; }
      current.workers = workers;
    }
    return current;
  }

  // Ordinary sessions need no owner, background resources or database
  // creation. Check again on input in case another TUI registered it since.
  async function attach(ctx: ExtensionContext, token?: string) {
    const file = ctx.sessionManager.getSessionFile();
    if (current || unavailable || disabled || !file) return;
    if (!token && !existsSync(path)) return;
    let db: Store | undefined;
    let coordinated = !!token;
    try {
      const ledger = db = await retryBusy(() => new Store(path));
      const id = ctx.sessionManager.getSessionId();
      coordinated ||= !!await retryBusy(() => ledger.thread(id));
      if (!coordinated) return;
      check(ctx.mode === "tui", "Registered thread sessions require interactive Pi; use /threads open.");
      // A pane can start while its owner is retrying the registration write.
      if (token) for (let tries = 0; tries < 180; tries++) {
        const r = await retryBusy(() => ledger.runtime(id));
        if (!r || r.token !== token || r.pane) break;
        await delay(100);
      }
      current = await retryBusy(() => new Member(pi, ctx, ledger, dir, token));
      current.workers = workers;
      const job = current.current();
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
    } finally { if (!current) db?.close(); }
  }
  pi.on("session_start", async (_event, ctx) => {
    const token = process.env.PI_THREADS_TOKEN;
    delete process.env.PI_THREADS_TOKEN;
    await attach(ctx, token);
    if (!current?.current() && ctx.sessionManager.getHeader()?.parentSession) {
      inherited = ctx.sessionManager.getBranch().some(e =>
        e.type === "custom_message" && e.customType === "thread-mail" ||
        e.type === "message" && e.message.role === "toolResult" && e.message.toolName.startsWith("thread_"));
      if (inherited) ctx.ui.notify("Fork has no thread authority. Set a new directive with /threads scope before delegating.", "warning");
    }
  });
  pi.on("input", async (event, ctx) => {
    await attach(ctx);
    if (disabled) return { action: "handled" };
    // A queued steer/follow-up may be withdrawn without ever being sent.
    // Don't let it replace the initiating directive, even before registration.
    if (!event.streamingBehavior) {
      conversation.input(ctx.mode === "tui" && event.source === "interactive" && !current?.current() && !inherited
        ? event.text : undefined);
    }
    const m = current;
    if (event.source === "interactive" && m) await m.guard(() => m.human(event.streamingBehavior ? "queued" : "prompt"));
  });
  pi.on("before_agent_start", event => {
    conversation.start(event.messageType === "user" ? event.prompt : undefined,
      () => stripFrontmatter(readFileSync(new URL("../../prompts/go.md", import.meta.url), "utf8")));
  });
  pi.on("user_bash", async (_event, ctx) => {
    await attach(ctx);
    if (disabled) return { result: { output: "No session ownership", exitCode: 1, cancelled: true, truncated: false } };
    const m = current;
    if (m) await m.guard(() => m.human("shell"));
  });
  pi.on("agent_start", async (_event, ctx) => {
    if (!current) await attach(ctx);
    if (disabled) return ctx.abort();
    const m = current;
    try { if (m) await m.guard(() => m.begin(), ctx.signal); }
    catch (error) {
      ctx.abort();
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
  pi.on("agent_settled", ({ aborted }) => {
    conversation.reset();
    return current?.finish(aborted);
  });
  pi.on("ui_prompt_start", () => { if (current) current.dialog = true; });
  pi.on("ui_prompt_end", () => { if (current) current.dialog = false; });
  pi.on("session_before_compact", () => { if (current) current.compacting = true; });
  pi.on("session_compact", () => { if (current) current.compacting = false; });
  pi.on("session_compact_failed", () => { if (current) current.compacting = false; });
  pi.on("session_info_changed", ({ name }) => {
    if (current && name) current.write(db => { db.run("UPDATE threads SET name=? WHERE id=?", name, current!.id); });
  });
  pi.on("session_tree", (_event, ctx) => {
    conversation.reset();
    if (!current) return;
    current.clear();
    current.write(db => {
      const job = current!.current();
      if (!job) {
        const anchor = db.thread(current!.id)?.anchor;
        const missing = !!anchor && !ctx.sessionManager.getBranch().some(e => e.id === anchor);
        db.run("UPDATE threads SET diverged=? WHERE id=?", Number(missing), current!.id);
        return;
      }
      db.run("UPDATE threads SET diverged=1 WHERE id=?", job.thread);
      interrupt(db, job, "Tree navigation; inspect the coordinated branch");
    });
    if (current.current()) current.warn("Branch changed. Return to the coordinated branch and use /threads resume .");
  });
  pi.on("tool_call", async (event, ctx) => {
    if (disabled) return { block: true, reason: "No session ownership", terminate: true };
    const m = current;
    if (!m) return;
    try {
      const denial = await m.guard(() => m.beforeTool(event.toolName, event.input), ctx.signal);
      if (denial) return { block: true, reason: denial };
    } catch (error) {
      m.warn(String(error));
      return { block: true, reason: String(error), terminate: true };
    }
  });
  const off = pi.events.on("delegate:activity", data => {
    const { active, queued } = data as { active: number; queued: number };
    workers = active + queued > 0;
    if (current) current.workers = workers;
  });
  pi.on("session_shutdown", () => {
    disabled = true;
    off();
    return current?.shutdown();
  });
  registerTools(pi, member, conversation);
  registerCommand(pi, member);
}
