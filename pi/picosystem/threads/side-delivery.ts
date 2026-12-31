import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Member } from "./member.ts";
import { canonical, savedTree, verifyContinuation, verifyOrigin, type Origin } from "./side-context.ts";
import { message, type Note } from "./side-save.ts";
import { sideIndex, type Side } from "./sides.ts";
import { check, type Assignment, type Store } from "./store.ts";
import { held } from "./work.ts";

// current() deliberately forgets finished jobs. A side must not mistake
// completion for reuse, or deliver into a subsequent assignment on this ID.
export function latest(db: Store, thread: string) {
  return db.get<Assignment>("SELECT * FROM assignments WHERE thread=? ORDER BY rowid DESC LIMIT 1", thread);
}

export function scopeMatches(db: Store, parent: Origin) {
  const job = latest(db, parent.id);
  const expected = parent.assignment;
  if (expected) return job?.id === expected.id && job.revision === expected.revision;
  if (!job) return true;
  // A standalone parent can become a coordinator, but not a different
  // assignment's child or a re-scoped coordinator.
  return !job.parent && job.revision === 1 && !db.get("SELECT 1 FROM assignments WHERE thread=? AND id<>?", parent.id, job.id);
}

function snapshot(ctx: ExtensionContext) {
  const tree = savedTree(ctx.sessionManager);
  check(realpathSync(ctx.cwd) === realpathSync(tree.header.cwd), "Open the original session in its original cwd");
  return { ...tree, ids: new Set(tree.branch.map(e => e.id)) };
}

export function inspect(ctx: ExtensionContext, parent: Origin, note: Note, prior?: string, view = snapshot(ctx)) {
  const { file, header, entries, branch, ids } = view;
  verifyOrigin(parent, file, header, branch);
  const found = entries.find(e => e.type === "custom_message" && e.customType === "side-note" &&
    (e.details as { id?: string })?.id === note.id);
  if (found) {
    check(ids.has(found.id) && found.type === "custom_message" && found.content === message(note).content,
      "Receipt on another branch or changed; inspect the original note");
    return found.id;
  }
  check(!prior || ids.has(prior), "Return to the branch with the previous save");
  verifyContinuation(parent, entries, branch);
}

type Incoming = Note & { data: string; prior: string | null };

export function receiver(pi: ExtensionAPI, agent: string, acquire: (ctx: ExtensionContext) => Member) {
  const file = join(agent, "sides", "index.db");
  let timer: NodeJS.Timeout | undefined;
  let closed = false, dialog = false, running = false;
  let warning: string | undefined;
  let shellLeaf: string | null | undefined;
  const retry = new Map<string, number>();
  let stopBoundary: (() => void) | undefined;

  function warn(ctx: ExtensionContext, reason: string) {
    if (warning === reason) return;
    warning = reason;
    ctx.ui.notify(`Side note pending: ${reason}. Inspect /sides and /parent in the side.`, "warning");
  }

  // Don't wait for the side DB on the parent's event loop. Only sessions with sides
  // need a timer, and only a confirmed save needs a Threads owner.
  function receive(ctx: ExtensionContext, busy: boolean) {
    if (closed || dialog || ctx.hasPendingMessages() || ctx.signal?.aborted) return;
    let db: DatabaseSync | undefined;
    try {
      db = sideIndex(file);
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='saves'").get()) return;
      const rows = db.prepare(`SELECT s.*, sides.data,
        (SELECT receipt FROM saves WHERE side=s.side AND rowid<s.rowid ORDER BY rowid DESC LIMIT 1) AS prior
        FROM saves s JOIN sides ON sides.id=s.side WHERE s.target=? AND s.receipt IS NULL
        AND NOT EXISTS (SELECT 1 FROM saves WHERE side=s.side AND rowid<s.rowid AND receipt IS NULL)
        ORDER BY s.rowid`).all(ctx.sessionManager.getSessionId()) as unknown as Incoming[];
      if (!rows.length) return;
      if (shellLeaf !== undefined) {
        const branch = ctx.sessionManager.getBranch();
        const start = shellLeaf === null ? 0 : branch.findIndex(e => e.id === shellLeaf) + 1;
        if (!branch.slice(start).some(e => e.type === "message" && e.message.role === "bashExecution")) return;
        shellLeaf = undefined;
      }
      let view: ReturnType<typeof snapshot> | undefined;
      for (const note of rows) {
        if ((retry.get(note.id) ?? 0) > Date.now()) continue;
        try {
          const { parent } = JSON.parse(note.data) as Side;
          // Don't register a copy as the original writer. A previous writer
          // can append and exit between the inbox scan and our claim, so
          // neither pending state nor a disk snapshot can cross that claim.
          const path = ctx.sessionManager.getSessionFile();
          check(path && canonical(path) === parent.file && ctx.sessionManager.getHeader()?.timestamp === parent.timestamp,
            "Original session changed");
          const m = acquire(ctx);
          if (!db.prepare("SELECT 1 FROM saves WHERE id=? AND receipt IS NULL").get(note.id)) continue;
          const receipt = inspect(ctx, parent, note, note.prior ?? undefined, view ??= snapshot(ctx));
          if (receipt) {
            m.db.owner(m.id, m.token);
            db.prepare("UPDATE saves SET receipt=?,hold=NULL WHERE id=? AND receipt IS NULL").run(receipt, note.id);
            warning = undefined;
            retry.delete(note.id);
            continue;
          }
          if (m.stage || m.handoff || m.compacting || m.dialog || m.closed || m.id !== parent.id) continue;
          const allowed = m.write(ledger => {
            check(scopeMatches(ledger, parent), "Assignment changed; review manually in the original side");
            const job = m.current();
            check(!ledger.thread(m.id)?.diverged && (!job || (job.admitted && !held(ledger, job))),
              "Check the original branch and thread holds");
            return !m.assigned || !!job;
          });
          if (!allowed) return;
          // Never steer, invalidate a staged completion, or ask for another
          // turn. Recheck persistence on the next tick before acknowledging.
          if (busy) return { type: "custom_message" as const, ...message(note) };
          pi.sendMessage(message(note), { triggerTurn: false });
          return;
        } catch (error) {
          retry.set(note.id, Date.now() + 30000);
          const reason = String(error);
          if (note.hold !== reason) db.prepare("UPDATE saves SET hold=? WHERE id=? AND receipt IS NULL").run(reason, note.id);
          warn(ctx, reason);
        }
      }
    } catch (error) {
      if (!String(error).includes("locked")) warn(ctx, String(error));
    } finally { db?.close(); }
  }

  function listen(ctx: ExtensionContext) {
    if (closed || timer) return;
    // SDK isIdle excludes compaction and tree navigation, but not ! commands.
    timer = setInterval(() => { if (!running && ctx.isIdle()) receive(ctx, false); }, 1200);
    timer.unref();
    stopBoundary = pi.on("turn_end", (event, current) => {
      if (!event.toolResults.length || event.outcome !== "completed" || event.context.pendingMessages.length) return;
      const entry = receive(current, true);
      if (entry) return { entries: [...event.entries, entry] };
    });
  }
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile() || !existsSync(file)) return;
    let db: DatabaseSync | undefined;
    try {
      db = sideIndex(file, true);
      if (db.prepare("SELECT 1 FROM sides WHERE json_extract(data,'$.parent.id')=? LIMIT 1").get(ctx.sessionManager.getSessionId())) listen(ctx);
    } catch { listen(ctx); } // retry a contended open
    finally { db?.close(); }
  });
  // isIdle can turn true inside agent_settled while Member is still
  // retrying its final ledger decision. Our handler runs after that one.
  pi.on("agent_start", () => { running = true; });
  pi.on("agent_settled", () => { running = false; });
  pi.on("user_bash", (_, ctx) => { shellLeaf = ctx.sessionManager.getLeafId(); });
  pi.on("session_tree", () => { retry.clear(); });
  pi.on("ui_prompt_start", () => { dialog = true; });
  pi.on("ui_prompt_end", () => { dialog = false; });
  pi.on("session_shutdown", () => { closed = true; clearInterval(timer); stopBoundary?.(); });
  return listen;
}
