import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { database, Member } from "./member.ts";
import { check, Store } from "./store.ts";
import { registerTools } from "./tools.ts";
import { registerCommand } from "./ui.ts";
import { interrupt } from "./work.ts";

export default function threads(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT === "1") return;
  let current: Member | undefined;
  let directive: string | undefined;
  let workers = false;
  let disabled = false;
  let inherited = false;
  let unavailable = false;
  let submitted: string | undefined;
  let starting: { prompt: string; directive: string } | undefined;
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
    if (current || unavailable || disabled || ctx.mode !== "tui" || !file) return;
    if (!token && !existsSync(path)) return;
    let db: Store | undefined;
    let coordinated = !!token;
    try {
      db = new Store(path);
      const id = ctx.sessionManager.getSessionId();
      coordinated ||= !!db.thread(id);
      if (!coordinated) return;
      // The child can reach session_start between new-window and recordPane.
      if (token) for (let tries = 0; tries < 20; tries++) {
        const r = db.runtime(id);
        if (!r || r.token !== token || r.pane) break;
        await delay(100);
      }
      current = new Member(pi, ctx, db, dir, token);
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
      ctx.ui.notify(`Threads: ${error}`, "error");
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
      submitted = event.source === "interactive" && !current?.current() && !inherited ? event.text : undefined;
    }
    if (event.source === "interactive") current?.human(event.streamingBehavior ? "queued" : "prompt");
  });
  pi.on("before_agent_start", event => {
    if (event.messageType === "user" && submitted) {
      // Preserve the user's /go limits, not just the unexpanded command.
      starting = { prompt: event.prompt, directive: /^\/go(?:\s|$)/.test(submitted) ? event.prompt : submitted };
    }
    submitted = undefined;
  });
  pi.on("user_bash", async (_event, ctx) => {
    await attach(ctx);
    check(!disabled, "No session ownership");
    current?.human("shell");
  });
  pi.on("agent_start", async (_event, ctx) => {
    if (!current) await attach(ctx);
    if (disabled) return ctx.abort();
    try { current?.begin(); }
    catch (error) {
      ctx.abort();
      current?.warn(`Cannot register this turn: ${error}`);
    }
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "user" && starting) {
      const body = typeof message.content === "string" ? message.content : message.content.find(c => c.type === "text")?.text;
      if (body === starting.prompt || body?.startsWith(starting.prompt + "\n\n")) directive = starting.directive;
      starting = undefined;
    }
    if (message.role === "user" || message.role === "custom") current?.clear();
  });
  pi.on("agent_settled", ({ aborted }) => {
    directive = submitted = starting = undefined;
    current?.settled(aborted);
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
    directive = undefined;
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
  pi.on("tool_call", event => {
    if (disabled) return { block: true, reason: "No session ownership", terminate: true };
    const m = current;
    if (!m) return;
    try {
      const denial = m.beforeTool(event.toolName, event.input);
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
    current?.shutdown();
  });
  registerTools(pi, member, () => directive);
  registerCommand(pi, member);
}
