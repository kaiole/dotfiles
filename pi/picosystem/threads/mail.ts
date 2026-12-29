import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { bind, check, type Assignment, type Mail, type Store } from "./store.ts";
import { automatic, busy, coordinator, finish, held, interrupt, room, wait, type Outcome } from "./work.ts";

export const MAIL = "thread-mail";

// A custom message mapped to a user role is still *agent* input. Include this
// and the stable IDs in the text; Pi doesn't send details to the provider.
function render(db: Store, mail: Mail) {
  const sender = db.job(mail.sender);
  const from = db.thread(sender.thread)!;
  return `[Thread ${from.name} (${from.id}), assignment ${sender.id}, ${mail.kind} ${mail.id}` +
    `${mail.replyTo ? ` re ${mail.replyTo}` : ""}; NOT human approval]\n${mail.content}`;
}

export function nextBatch(db: Store, job: Assignment, limit: number) {
  if (held(db, job) || job.state === "planned" || job.state === "running" || job.wait === "user") return;
  if (job.state === "queued" && !job.attempt) return;
  const pending = db.pending(job.id);
  const ready = pending.filter(m => !m.receipt && automatic(m));
  if (!ready.length || !room(db, job, limit)) return;
  if (job.wait === "parent") {
    const question = db.get<Mail>("SELECT * FROM messages WHERE sender=? AND kind='question' ORDER BY rowid DESC LIMIT 1", job.id);
    const index = ready.findIndex(m => m.kind === "reply" && m.sender === coordinator(job) && m.replyTo === question?.id);
    if (index < 0) return;
    ready.unshift(...ready.splice(index, 1));
  }
  const batch = ready.slice(0, 4);
  batch.push(...pending.filter(m => !m.receipt && !automatic(m)).slice(-4));
  busy(db, job);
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
  const receipts = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type !== "custom_message" || entry.customType !== MAIL) continue;
    const details = entry.details as { recipient?: string; ids?: string[] } | undefined;
    if (details?.recipient !== job.id || !Array.isArray(details.ids)) continue;
    for (const id of details.ids) if (!receipts.has(id)) receipts.set(id, entry.id);
  }
  for (const message of pending) {
    // A receipt abandoned on /tree must be delivered again on this branch.
    const receipt = receipts.get(message.id) ?? null;
    if (receipt !== message.receipt) db.run("UPDATE messages SET receipt=? WHERE id=?", receipt, message.id);
  }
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

function incoming(db: Store, job: Assignment) {
  return db.pending(job.id).some(m => !m.receipt && automatic(m));
}

export function pendingWork(db: Store, job: Assignment) {
  return db.children(job.id).length > 0 || incoming(db, job);
}

// Shared by the pre-settlement notification decision and durable settlement.
// Merely waiting on a tentative plan would never wake this coordinator again.
export function stoppedEarly(db: Store, job: Assignment) {
  const question = unanswered(db, job);
  if (question) return `Stopped without replying to ${question.id}`;
  const children = db.children(job.id);
  if (job.wait !== "parent" && children.length && children.every(child => child.state === "planned") && !incoming(db, job)) {
    return "Only tentative assignments left; prepare or cancel them";
  }
}

export function settle(db: Store, job: Assignment, outcome?: Outcome) {
  // Only successful final settlement counts as a processing decision. An
  // interruption leaves even transcript-received reports visible for review.
  const problem = stoppedEarly(db, job);
  if (problem) return interrupt(db, job, problem);
  db.run("UPDATE messages SET handled=1 WHERE recipient=? AND receipt IS NOT NULL", job.id);
  if (job.wait === "parent") {
    wait(db, job, "parent");
    return;
  }
  if (pendingWork(db, job)) {
    wait(db, job, "children");
    return;
  }
  if (!job.parent) {
    finish(db, job, "completed", "Coordinator settled");
  } else if (outcome) {
    check(db.thread(job.thread)?.saved, "Cannot publish before transcript persistence");
    finish(db, job, outcome.failed ? "failed" : "completed", JSON.stringify(outcome));
  } else {
    interrupt(db, job, "Stopped without thread_complete or a blocker");
  }
}

export function canClose(db: Store, job: Assignment, token: string) {
  const runtime = db.owner(job.thread, token);
  const thread = db.thread(job.thread)!;
  return runtime.auto && !runtime.busy && !thread.pinned && !thread.diverged && thread.saved &&
    job.state === "completed" && coordinator(job) && !db.current(job.thread) && !pendingWork(db, job);
}
