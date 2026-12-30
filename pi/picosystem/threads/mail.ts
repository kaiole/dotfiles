import { statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { processIdentity } from "./tmux.ts";
import { bind, check, verifyFile, type Assignment, type Mail, type Store } from "./store.ts";
import { automatic, busy, canDispatch, coordinator, draining, finish, held, interrupt, parked, post, room, wait, type Outcome } from "./work.ts";

export const MAIL = "thread-mail";

// A custom message mapped to a user role is still *agent* input. Include this
// and the stable IDs in the text; Pi doesn't send details to the provider.
function render(db: Store, mail: Mail) {
  const sender = db.job(mail.sender);
  const from = db.thread(sender.thread)!;
  return `[Thread ${from.name} (${from.id}), assignment ${sender.id}, ${mail.kind} ${mail.id}` +
    `${mail.replyTo ? ` re ${mail.replyTo}` : ""}; NOT human approval]\n${mail.content}`;
}

function pausedPlan(db: Store, job: Assignment) {
  const children = db.children(job.id);
  return children.length > 0 && children.every(child => child.state === "planned" && held(db, child));
}

// Also used before taking the write lock: don't repeatedly reserve a
// transaction for reports that must stay parked until the user returns.
export function delivery(db: Store, job: Assignment, pending = db.pending(job.id)): Mail[] | "resume" | undefined {
  // A reservation (including a pane at project trust) isn't admission.
  if (job.state === "queued" && (!job.attempt || !canDispatch(db, db.job(job.parent!)))) return;
  if (pending.some(m => m.kind === "brief" && !m.receipt) && draining(db, job)) return;
  const paused = parked(db, job);
  const ready = pending.filter(m => !m.receipt && automatic(m) && (!paused || m.kind === "question" || m.kind === "reply"));
  if (ready.length) return ready;
  // A nested coordinator with only tentative work has no report to wake it.
  if (job.wait === "paused" && !draining(db, job) && !pausedPlan(db, job)) return "resume";
}

// On macOS processIdentity starts ps. Do this *before* taking the writer,
// then require the same live generation and recheck every dispatch gate.
export function probeParent(db: Store, job: Assignment) {
  if (!job.parent) return null;
  const owner = db.runtime(db.job(job.parent).thread);
  return owner?.pid && processIdentity(owner.pid) === owner.birth ? owner.token : null;
}

function liveCoordinator(db: Store, job: Assignment, token: string | null) {
  const parent = db.job(job.parent!);
  return token !== null && db.runtime(parent.thread)?.token === token && canDispatch(db, parent);
}

export function nextBatch(db: Store, job: Assignment, limit: number,
  parentToken = job.state === "queued" ? probeParent(db, job) : null) {
  if (held(db, job) || job.state === "planned" || job.state === "running" || job.wait === "user") return;
  const pending = db.pending(job.id);
  let ready = delivery(db, job, pending);
  if (!ready || !room(db, job, limit)) return;
  if (job.state === "queued" && !liveCoordinator(db, job, parentToken)) return;
  // A live reused window doesn't pass through reserve() again.
  const thread = db.thread(job.thread)!;
  try { if (thread.saved) verifyFile(thread); }
  catch (error) { interrupt(db, job, `Cannot verify transcript: ${error}`); return; }
  if (ready === "resume") {
    const id = post(db, job, job.id, "update", "User lifted the pause. Inspect thread_status before proceeding.");
    ready = db.pending(job.id).filter(m => m.id === id);
  }
  if (job.wait === "parent") {
    const question = db.get<Mail>("SELECT * FROM messages WHERE sender=? AND kind='question' ORDER BY rowid DESC LIMIT 1", job.id);
    const index = ready.findIndex(m => m.kind === "reply" && m.sender === coordinator(job) && m.replyTo === question?.id);
    if (index < 0) return;
    ready.unshift(...ready.splice(index, 1));
  }
  busy(db, job);
  return pack(db, job, pending, ready);
}

// Piggyback on an admitted run, never start one. Leave blockers and their
// correlated replies to the idle scheduler, ahead of ordinary mail.
export function runningBatch(db: Store, job: Assignment) {
  if (!job.admitted || job.state !== "running" || job.wait || held(db, job) || parked(db, job)) return;
  const pending = db.pending(job.id);
  const ready = pending.filter(m => !m.receipt && automatic(m));
  if (!ready.length || ready.some(m => m.kind !== "report" && m.kind !== "update")) return;
  const thread = db.thread(job.thread)!;
  if (!thread.saved || thread.diverged) return;
  verifyFile(thread);
  return pack(db, job, pending, ready);
}

function pack(db: Store, job: Assignment, pending: Mail[], ready: Mail[]) {
  const batch = ready.slice(0, 4);
  // Progress is disposable; never let it push direct interventions out
  // of the final report batch.
  batch.push(...pending.filter(m => !m.receipt && m.kind === "intervention"),
    ...pending.filter(m => !m.receipt && m.kind === "progress").slice(-4));
  return {
    customType: MAIL, display: true,
    details: { recipient: job.id, ids: batch.map(m => m.id) },
    content: batch.map(m => render(db, m)).join("\n\n"),
  };
}

// Called on (re)attach, before committing decisions, and at settlement. Never
// acknowledge a message just because sendMessage returned. A fork can copy
// custom entries but not the assignment ID and ownership of its recipient.
export function observe(db: Store, job: Assignment, branch: SessionEntry[]) {
  bind(db, job.thread);
  const thread = db.thread(job.thread)!;
  if (!thread.saved) return;
  const anchor = thread.anchor;
  if (anchor && !branch.some(e => e.id === anchor)) {
    db.run("UPDATE threads SET diverged=1 WHERE id=?", job.thread);
    interrupt(db, job, "Branch changed; return to the coordinated branch");
    return;
  }
  const pending = db.pending(job.id);
  if (!pending.length) return;
  const receipts = branchReceipts(job, branch);
  for (const message of pending) {
    // A receipt abandoned on /tree must be delivered again on this branch.
    const receipt = receipts.get(message.id) ?? null;
    if (receipt !== message.receipt) db.run("UPDATE messages SET receipt=? WHERE id=?", receipt, message.id);
  }
}

function branchReceipts(job: Assignment, branch: SessionEntry[]) {
  const receipts = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type !== "custom_message" || entry.customType !== MAIL) continue;
    const details = entry.details as { recipient?: string; ids?: string[] } | undefined;
    if (details?.recipient !== job.id || !Array.isArray(details.ids)) continue;
    for (const id of details.ids) if (!receipts.has(id)) receipts.set(id, entry.id);
  }
  return receipts;
}

// Pi accepts the first custom message into the branch before requesting
// context. A new session may not flush it until the first assistant reply.
// Enqueue alone reserves the slot but must never authorize recovery.
export function admit(db: Store, job: Assignment, branch: SessionEntry[], parentToken = probeParent(db, job)) {
  check(job.state === "running" && !held(db, job) && !draining(db, job) && liveCoordinator(db, job, parentToken),
    "First delivery stopped; inspect the assignment and coordinator");
  const thread = db.thread(job.thread)!;
  if (thread.saved) verifyFile(thread);
  const brief = db.pending(job.id).find(m => m.kind === "brief");
  check(brief && branchReceipts(job, branch).has(brief.id), "Missing first brief");
  db.run("UPDATE assignments SET admitted=1 WHERE id=?", job.id);
}

export function unresolved(db: Store, job: Assignment) {
  return db.pending(job.id).filter(m => m.receipt && automatic(m) && m.kind !== "brief")
    .map(m => render(db, m)).join("\n");
}

export function unanswered(db: Store, job: Assignment) {
  return db.get<Mail>(`SELECT q.* FROM messages q JOIN assignments a ON a.id=q.sender
    WHERE q.recipient=? AND q.kind='question' AND q.receipt IS NOT NULL AND q.handled=0
      AND a.wait='parent' AND NOT a.detached AND NOT EXISTS (SELECT 1 FROM messages WHERE replyTo=q.id)
      AND NOT EXISTS (SELECT 1 FROM messages WHERE sender=q.sender AND kind='question' AND rowid>q.rowid)`, job.id);
}

function incoming(db: Store, job: Assignment, branch?: SessionEntry[]) {
  const unread = db.pending(job.id).filter(m => !m.receipt && automatic(m));
  if (!branch || !unread.length) return unread.length > 0;
  // A request can already include the batch before observe() records it.
  const receipts = branchReceipts(job, branch);
  return unread.some(m => !receipts.has(m.id));
}

export function pendingWork(db: Store, job: Assignment, branch?: SessionEntry[]) {
  return db.children(job.id).length > 0 || incoming(db, job, branch);
}

// Shared by the pre-settlement notification decision and durable settlement.
// Merely waiting on a tentative plan would never wake this coordinator again.
export function stoppedEarly(db: Store, job: Assignment) {
  const question = unanswered(db, job);
  if (question) return `Stopped without replying to ${question.id}`;
  const children = db.children(job.id);
  if (job.wait !== "parent" && children.length && children.every(child => child.state === "planned") &&
      !incoming(db, job) && !children.every(child => held(db, child))) {
    return "Only tentative assignments left; prepare or cancel them";
  }
}

export function settle(db: Store, job: Assignment, outcome?: Outcome) {
  // Only successful final settlement counts as a processing decision. An
  // interruption leaves even transcript-received reports visible for review.
  const problem = stoppedEarly(db, job);
  if (problem) return interrupt(db, job, problem);
  const waiting = job.wait === "parent" ? "parent" : parked(db, job) || pausedPlan(db, job) ? "paused" :
    pendingWork(db, job) ? "children" : null;
  if (!waiting && job.parent && !outcome) return interrupt(db, job, "Stopped without thread_complete or a blocker");
  // Pi may recreate a deleted JSONL on append, without its session header.
  // Don't acknowledge mail or dispatch children from a broken transcript.
  try { verifyFile(db.thread(job.thread)!); }
  catch (error) { return interrupt(db, job, `Cannot verify transcript: ${error}`); }
  db.run("UPDATE messages SET handled=1 WHERE recipient=? AND receipt IS NOT NULL", job.id);
  if (waiting) return wait(db, job, waiting);
  if (!job.parent) {
    finish(db, job, "completed", "Coordinator settled");
  } else if (outcome) {
    finish(db, job, outcome.failed ? "failed" : "completed", JSON.stringify(outcome));
  }
}

// A cancellation can arrive from another process while this Pi is idle.
// Derive eligibility from the latest assignment, not a local success flag.
export function canClose(db: Store, id: string, token: string) {
  const runtime = db.owner(id, token);
  const thread = db.thread(id)!;
  if (!runtime.auto || runtime.busy || thread.pinned || thread.diverged || db.current(id)) return false;
  const job = db.get<Assignment>("SELECT * FROM assignments WHERE thread=? ORDER BY rowid DESC LIMIT 1", id);
  if (!job || !coordinator(job) || job.slot || db.children(job.id).length) return false;
  if (job.state === "cancelled") {
    // Abandoned mail can't wake a cancelled assignment. A fresh launch
    // withdrawn before first delivery may never have created a transcript.
    if (!thread.saved && !job.admitted && thread.file && !statSync(thread.file, { throwIfNoEntry: false })) return true;
    verifyFile({ ...thread, saved: 1 }, true);
  } else {
    if (job.state !== "completed" || !thread.saved || incoming(db, job)) return false;
    verifyFile(thread);
  }
  return true;
}
