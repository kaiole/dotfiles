import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Member } from "./member.ts";
import { observe } from "./mail.ts";
import { worktreeStatus } from "./worktree.ts";
import { reconcile } from "./runtime.ts";
import { check, paneOf, type Assignment, type Store, type Worker } from "./store.ts";
import { active, automatic, control, coordinator, draining, resumeSnapshot, root, scope, type Control } from "./work.ts";

// One indexed walk on the status tick, not per render or model request.
// Skip detached branches. Cancelled assignments don't count as threads,
// but their processes can still be draining. Local workers have their own status.
export function nestedCounts(db: Store, parent: string) {
  const { nested, workers } = db.get<{ nested: number; workers: number }>(`
    WITH RECURSIVE below(id,state,depth) AS (
      SELECT id,state,1 FROM assignments WHERE parent=? AND detached=0 AND state NOT IN ('completed','failed')
      UNION ALL
      SELECT a.id,a.state,b.depth+1 FROM assignments a JOIN below b ON a.parent=b.id
        WHERE a.detached=0 AND a.state NOT IN ('completed','failed')
    )
    SELECT count(*) FILTER (WHERE depth>1 AND state<>'cancelled') nested,
      total((SELECT count(*) FROM workers w WHERE w.assignment=below.id
        AND w.state IN ('queued','starting','running'))) workers
    FROM below`, parent)!;
  return [nested && `${nested} nested`, workers && `↳ ${workers} worker${workers === 1 ? "" : "s"}`].filter(Boolean);
}

function row(db: Store, job: Assignment) {
  const t = db.thread(job.thread)!;
  const r = db.runtime(t.id);
  const runtime = !r ? "offline" : r.pid ? "online" : r.stalled ? "starting (check trust)" : "starting";
  const holds = db.pauses(job.id);
  const selection = [job.model, job.thinking].filter(Boolean).join(" ");
  const flags = [job.wait, job.detached && "detached", t.pinned && "pinned", t.diverged && "branch changed",
    job.paused && "user pause", job.subtree && "user tree pause",
    holds.length ? `starts paused by ${holds.map(h => h.issuer).join(", ")}` : active(job) && draining(db, job) && "starts paused above",
  ].filter(Boolean);
  return `${job.id} ${t.name} · ${job.state} ${flags.join(" ")} · ${runtime} ${r && paneOf(r)?.pane || ""}` +
    (selection ? ` · requested ${selection}` : "") + ` · ${t.cwd}`;
}

// Show each invocation (including continued workers), not just the latest
// meta.json for a name. Receipt and successful processing are different.
function workerRows(db: Store, job: Assignment, indent: string) {
  const rows = db.all<Worker & { receipt: string | null; handled: number | null; orphan: number }>(
    `SELECT w.*,m.receipt,m.handled,r.token IS NULL AS orphan FROM workers w
      LEFT JOIN messages m ON w.message=m.id LEFT JOIN runtimes r ON w.owner=r.token
      WHERE w.assignment=? ORDER BY w.rowid`, job.id);
  return rows.map(w => {
    const delivery = w.discarded ? "discarded" : !w.message ? "" : w.handled ? "processed" : w.receipt ? "received" : "unread";
    const live = w.state === "running" || w.state === "starting";
    const status = [w.background ? "background" : "foreground", w.state, delivery,
      live && w.pid && `pid ${w.pid}`, live && w.orphan && "orphan; check process"].filter(Boolean);
    return `${indent}↳ ${w.name} (${w.agent}, r${w.revision}) · ${status.join(" · ")} · ${w.cwd}`;
  });
}

export function describe(db: Store, job: Assignment, human: boolean) {
  const t = db.thread(job.thread)!;
  const children = db.all<Assignment>("SELECT * FROM assignments WHERE parent=? ORDER BY rowid DESC", job.id);
  const managed = (a: Assignment) => {
    const tree = db.worktree(a.thread);
    return tree && worktreeStatus(tree);
  };
  // Model-facing status shows workerRows, never a second copy of answers
  // that would bypass a delivery hold or survive revocation in a tool result.
  const inbox = db.pending(job.id).filter(m => human || m.kind !== "worker");
  return [row(db, job), managed(job), `Session ${job.thread} · origin ${t.origin ?? "none"}`, human && (t.saved ? t.file : "Not yet persisted"),
    human && scope(db, job), job.outcome, ...workerRows(db, job, "  "), ...inbox.map(m => `${m.kind} ${m.id} from ${m.sender} (${m.receipt ? "received" : automatic(m) ? "unread" : "passive"}): ${m.content}`),
    ...children.flatMap(a => [`${a.decision}: ${row(db, a)} · session ${a.thread}`, managed(a), a.outcome ?? a.brief, ...workerRows(db, a, "  ")]),
  ].filter(Boolean).join("\n");
}

function tree(db: Store, workers = false) {
  const rows: string[] = [];
  const jobs = db.all<Assignment>("SELECT * FROM assignments ORDER BY rowid DESC");
  function show(parent: string | null, indent: string) {
    for (const job of jobs) if (job.parent === parent) {
      rows.push(indent + row(db, job));
      if (workers) rows.push(...workerRows(db, job, indent + "  "));
      show(job.id, indent + "  ");
    }
  }
  show(null, "");
  return rows;
}

// Reuse the command path below for validation, confirmation and recovery.
async function pick(db: Store, ctx: ExtensionContext) {
  for (;;) {
    const rows = tree(db);
    if (!rows.length) return ctx.ui.notify("No assignments yet.", "info");
    const selected = await ctx.ui.select("Thread assignments", rows);
    if (!selected) return;
    const job = db.job(selected.trimStart().split(" ", 1)[0]);
    const choices = ["show", "open"];
    if (active(job)) {
      for (const action of ["pause", "resume", "interrupt", "cancel", "scope", "revoke"]) {
        choices.push(action, `${action} tree`);
      }
      if (coordinator(job) && job.admitted) choices.push("detach");
    }
    if (db.thread(job.thread)?.pinned) choices.push("release");
    const choice = await ctx.ui.select(row(db, job), choices);
    if (!choice) continue;
    const [verb, suffix] = choice.split(" ");
    return [verb, job.id, suffix];
  }
}

const actions: Control[] = ["pause", "resume", "interrupt", "cancel", "detach", "release", "scope", "revoke"];
const help = "/threads pick · /threads [show|open|pause|resume|interrupt|cancel|detach|release|scope|revoke] <assignment-id|.> [tree]";

export function registerCommand(pi: ExtensionAPI, member: (ctx: ExtensionContext) => Promise<Member>) {
  pi.registerCommand("threads", {
    description: `Interactive assignments and recovery: ${help}`,
    handler: async (args, ctx) => {
      try {
        const m = await member(ctx);
        const db = m.db;
        reconcile(db);
        const command = args.trim() === "pick" ? await pick(db, ctx) : args.trim().split(/\s+/);
        if (!command) return;
        const [verb, target, suffix] = command;
        const action = verb as Control;
        if (!verb) return ctx.ui.notify(`${tree(db, true).join("\n") || "No assignments yet."}\n${help}`, "info");
        const job = !target || target === "." ? m.current() : db.job(target);
        if (action === "scope" && !job) {
          const text = await ctx.ui.editor("User directive for this coordination tree");
          if (text?.trim()) {
            check(!m.unboundWork && ctx.isIdle(), "Wait for this turn and its local workers to finish");
            const anchor = ctx.sessionManager.getLeafId();
            m.write(db => {
              root(db, m.id, text, "interactive scope", m.capacity, m.workerLimit);
              db.run("UPDATE threads SET anchor=? WHERE id=?", anchor, m.id);
            });
          }
          return;
        }
        check(job, help);
        if (verb === "show") return ctx.ui.notify(describe(db, job, true), "info");
        if (verb === "open") return await m.open(job.thread);
        check(actions.includes(action) && (!suffix || suffix === "tree"), help);
        const text = action === "scope" ? await ctx.ui.editor(suffix ? "Replace inherited scope and interrupt subtree" : "Local human override (interrupts only here)", suffix ? job.constraintsText : job.localScope ?? "") : undefined;
        if (action === "scope" && !text?.trim()) return;
        const stops = action === "resume" ? resumeSnapshot(db, job, suffix === "tree") : undefined;
        if (["cancel", "detach", "resume", "revoke"].includes(action) &&
            !await ctx.ui.confirm(`${action} ${job.id}${suffix ? " and descendants" : ""}?`, describe(db, job, true))) return;
        const branch = action === "resume" && job.thread === m.id ? ctx.sessionManager.getBranch() : undefined;
        m.write(db => {
          const live = db.job(job.id);
          check(live.revision === job.revision, "Assignment changed; inspect it again");
          if (stops) check(stops === resumeSnapshot(db, live, suffix === "tree"), "Stops changed; inspect them again");
          if (branch) {
            const anchor = db.thread(m.id)?.anchor;
            check(!anchor || branch.some(e => e.id === anchor), "Return to the coordinated branch first");
            db.run("UPDATE threads SET diverged=0 WHERE id=?", m.id);
            observe(db, live, branch);
          }
          control(db, live, action, suffix === "tree", text);
        });
        if (action === "release" && job.thread === m.id) m.editing = false;
        ctx.ui.notify(row(db, db.job(job.id)), "info");
      } catch (error) { ctx.ui.notify(String(error), "error"); }
    },
  });
}
