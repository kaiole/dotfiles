import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Member } from "./member.ts";
import { digest, readTranscript, verifyOrigin, type Origin } from "./side-context.ts";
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
  const sm = ctx.sessionManager;
  const file = sm.getSessionFile(), header = sm.getHeader(), branch = sm.getBranch();
  check(file && header && realpathSync(ctx.cwd) === realpathSync(header.cwd), "Open the original session in its original cwd");
  const disk = readTranscript(file);
  // Tree navigation alone need not have appended anything. Check *all*
  // persisted entries against the writer, not just the last disk branch.
  check(digest(sm.getEntries()) === digest(disk.entries), "Transcript changed; reopen the original session");
  check(header.id === disk.header.id && header.timestamp === disk.header.timestamp &&
    header.cwd === disk.header.cwd, "Original session changed");
  return { file, disk, branch, ids: new Set(branch.map(e => e.id)) };
}

export function inspect(ctx: ExtensionContext, parent: Origin, note: Note, prior?: string, view = snapshot(ctx)) {
  const { file, disk, branch, ids } = view;
  verifyOrigin(parent, file, disk.header, branch);
  const found = disk.entries.find(e => e.type === "custom_message" && e.customType === "side-note" &&
    (e.details as { id?: string })?.id === note.id);
  if (found) {
    check(ids.has(found.id) && found.type === "custom_message" && found.content === message(note).content,
      "Receipt on another branch or changed; inspect the original note");
    return found.id;
  }
  check(!prior || ids.has(prior), "Return to the branch with the previous save");
  // An ancestor of the original continuation, or a newer sibling forked
  // below the same prefix, isn't a safe place to inject queued context.
  // A side opened after /tree can be anchored at A even though A→B
  // already exists. Only follow children written *after* the capture.
  const frontier = parent.frontier === undefined ? parent.anchor : parent.frontier;
  const start = frontier ? disk.entries.findIndex(e => e.id === frontier) + 1 : 0;
  check(!frontier || start, "Original transcript frontier changed");
  let next = parent.anchor;
  for (let i = start; i < disk.entries.length; i++) {
    const e = disk.entries[i];
    if (e.parentId === next) next = e.id;
  }
  check(next === (branch.at(-1)?.id ?? null), "Return to the original continuation in /tree");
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
          const receipt = inspect(ctx, parent, note, note.prior ?? undefined, view ??= snapshot(ctx));
          const m = acquire(ctx);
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
