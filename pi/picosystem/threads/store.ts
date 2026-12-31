import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkerHistory } from "../workers.ts";
import type { Pane } from "./tmux.ts";

// One local ledger per agent directory. The session JSONL is still the only
// transcript. In particular, an outbox write isn't proof Pi accepted anything.
const schema = `
CREATE TABLE threads (
  id TEXT PRIMARY KEY, origin TEXT REFERENCES threads, name TEXT NOT NULL, cwd TEXT NOT NULL,
  checkout TEXT NOT NULL, file TEXT UNIQUE, saved INTEGER NOT NULL DEFAULT 0, anchor TEXT,
  pinned INTEGER NOT NULL DEFAULT 0, diverged INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE assignments (
  id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, parent TEXT REFERENCES assignments,
  root TEXT NOT NULL REFERENCES assignments, decision TEXT, cause TEXT, brief TEXT NOT NULL,
  constraintsText TEXT NOT NULL, source TEXT NOT NULL, localScope TEXT, revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK(state IN ('planned','queued','running','waiting','interrupted','cancelled','completed','failed')),
  wait TEXT, outcome TEXT, priority INTEGER NOT NULL DEFAULT 0, parallel INTEGER NOT NULL DEFAULT 0,
  detached INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, subtree INTEGER NOT NULL DEFAULT 0,
  slot INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0, capacity INTEGER NOT NULL,
  UNIQUE(parent,decision)
) STRICT;
CREATE UNIQUE INDEX one_active ON assignments(thread) WHERE state NOT IN ('completed','failed','cancelled');
CREATE INDEX children ON assignments(parent);
CREATE INDEX slots ON assignments(root) WHERE slot=1;
CREATE TABLE runtimes (
  thread TEXT PRIMARY KEY REFERENCES threads, token TEXT NOT NULL UNIQUE, started INTEGER NOT NULL,
  pid INTEGER, birth TEXT, pane TEXT, auto INTEGER NOT NULL, closing INTEGER NOT NULL DEFAULT 0,
  busy INTEGER NOT NULL DEFAULT 0, stalled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE messages (
  id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES assignments, recipient TEXT NOT NULL REFERENCES assignments,
  attempt INTEGER NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, replyTo TEXT REFERENCES messages,
  receipt TEXT, handled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX inbox ON messages(recipient,handled);
CREATE UNIQUE INDEX reply ON messages(replyTo) WHERE replyTo IS NOT NULL;
CREATE TABLE permissions (
  id TEXT PRIMARY KEY, assignment TEXT NOT NULL REFERENCES assignments, revision INTEGER NOT NULL,
  action TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL
) STRICT;
PRAGMA user_version=1;`;

// Separate from user pause/recovery flags. A parent and child can both
// hold the same subtree; neither can remove the other's hold.
const pauseSchema = `
CREATE TABLE pauses (
  target TEXT NOT NULL REFERENCES assignments, issuer TEXT NOT NULL REFERENCES assignments,
  id TEXT NOT NULL, PRIMARY KEY(target,issuer)
) STRICT;
PRAGMA user_version=2;`;

// Reservation is not proof a child ever received authority to start. In
// older ledgers an interrupted launch with no receipt needs fresh preparation.
const admissionSchema = `
ALTER TABLE assignments ADD COLUMN admitted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE assignments ADD COLUMN pauseGeneration INTEGER NOT NULL DEFAULT 0;
UPDATE assignments SET admitted=1 WHERE parent IS NULL OR state IN ('completed','failed') OR
  EXISTS (SELECT 1 FROM messages WHERE recipient=assignments.id AND kind='brief' AND (handled OR receipt IS NOT NULL));
UPDATE assignments SET state='interrupted',revision=revision+1,wait=NULL,slot=0,
  outcome='Unverified legacy admission; inspect before resuming'
  WHERE admitted=0 AND state IN ('running','waiting');
PRAGMA user_version=3;`;

// Runs, not names: a continued worker can have multiple outstanding results.
// Keep process ownership beyond the interactive runtime's lifetime. Only
// delivery uses the normal outbox; a queued invocation is never replayed.
const workerSchema = `
ALTER TABLE assignments ADD COLUMN workerLimit INTEGER NOT NULL DEFAULT 32;
CREATE TABLE workers (
  id TEXT PRIMARY KEY, assignment TEXT NOT NULL REFERENCES assignments, revision INTEGER NOT NULL,
  owner TEXT NOT NULL, name TEXT NOT NULL, session TEXT NOT NULL, agent TEXT NOT NULL,
  cwd TEXT NOT NULL, checkout TEXT NOT NULL, writable INTEGER NOT NULL, parallel INTEGER NOT NULL,
  background INTEGER NOT NULL, pid INTEGER, birth TEXT,
  state TEXT NOT NULL CHECK(state IN ('queued','starting','running','done','failed','cancelled','lost')),
  message TEXT REFERENCES messages, discarded INTEGER NOT NULL DEFAULT 0, foregroundSettled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX assignment_workers ON workers(assignment,state);
CREATE INDEX executing_workers ON workers(state,checkout) WHERE state IN ('starting','running');
PRAGMA user_version=4;`;

// One-shot external effect. Only the creator can transition preparing to
// ready. Missing evidence (including a lost creator) never permits replay.
const worktreeSchema = `
CREATE TABLE worktrees (
  thread TEXT PRIMARY KEY REFERENCES threads, intent TEXT NOT NULL,
  source TEXT NOT NULL, commonDir TEXT NOT NULL, base TEXT NOT NULL,
  destination TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, revision INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('preparing','held','ready')),
  identity TEXT, error TEXT
) STRICT;
PRAGMA user_version=5;`;

// Per assignment, not per session: reuse can override either saved value.
// Old decisions and new coordinator roots have no requested selection.
const selectionSchema = `
ALTER TABLE assignments ADD COLUMN model TEXT;
ALTER TABLE assignments ADD COLUMN thinking TEXT;
PRAGMA user_version=6;`;
const migrations = [schema, pauseSchema, admissionSchema, workerSchema, worktreeSchema, selectionSchema];

export interface Worktree {
  thread: string; intent: string; source: string; commonDir: string; base: string;
  destination: string; owner: string; revision: number;
  phase: "preparing" | "held" | "ready"; identity: string | null; error: string | null;
}

export interface Worker {
  id: string; assignment: string; revision: number; owner: string; name: string; session: string; agent: string;
  cwd: string; checkout: string; writable: number; parallel: number; background: number;
  pid: number | null; birth: string | null; message: string | null; discarded: number; foregroundSettled: number;
  state: "queued" | "starting" | "running" | "done" | "failed" | "cancelled" | "lost";
}

export interface Thread {
  id: string; origin: string | null; name: string; cwd: string; checkout: string;
  file: string | null; saved: number; anchor: string | null; pinned: number; diverged: number;
}
export interface Assignment {
  id: string; thread: string; parent: string | null; root: string; decision: string | null; cause: string | null;
  model: string | null; thinking: string | null;
  brief: string; constraintsText: string; source: string; localScope: string | null; revision: number;
  state: "planned" | "queued" | "running" | "waiting" | "interrupted" | "cancelled" | "completed" | "failed";
  wait: "user" | "parent" | "children" | "paused" | null; outcome: string | null; priority: number; parallel: number;
  detached: number; paused: number; subtree: number; pauseGeneration: number;
  slot: number; attempt: number; admitted: number; capacity: number; workerLimit: number;
}
export interface Runtime {
  thread: string; token: string; started: number; pid: number | null; birth: string | null; pane: string | null;
  auto: number; closing: number; busy: number; stalled: number;
}
export interface Mail {
  id: string; sender: string; recipient: string; attempt: number;
  kind: "brief" | "report" | "question" | "reply" | "update" | "progress" | "intervention" | "recovery" | "worker";
  content: string; replyTo: string | null; receipt: string | null; handled: number;
}

export function paneOf(runtime: Runtime): Pane | undefined {
  return runtime.pane ? JSON.parse(runtime.pane) : undefined;
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function verifyFile(thread: Thread, closingCancellation = false) {
  check(thread.file && thread.saved, "No verified transcript yet");
  const fd = openSync(thread.file, "r");
  try {
    const buffer = Buffer.alloc(32 * 1024);
    const line = buffer.toString("utf8", 0, readSync(fd, buffer)).split("\n", 1)[0];
    const header = JSON.parse(line);
    // A cancelled worker may outlive its temporary checkout. Only for
    // shutdown, accept its exact recorded path if the directory is gone.
    const removed = closingCancellation && header.cwd === thread.cwd && !statSync(header.cwd, { throwIfNoEntry: false });
    check(header.type === "session" && header.id === thread.id && (removed || realpathSync(header.cwd) === thread.cwd),
      `Wrong transcript for ${thread.id}`);
  } finally { closeSync(fd); }
}

export function bind(db: Store, id: string) {
  const thread = db.thread(id)!;
  if (!thread.saved && thread.file && existsSync(thread.file)) {
    verifyFile({ ...thread, saved: 1 });
    db.run("UPDATE threads SET saved=1 WHERE id=?", id);
  }
}

// Node reports both SQLITE_BUSY and extended codes (e.g. BUSY_TIMEOUT).
export function ledgerBusy(error: unknown) {
  return (Number((error as { errcode?: number } | null)?.errcode) & 255) === 5;
}

export const contentionMs = 15_000;

// Retry only a synchronous ledger decision: BEGIN didn't run the callback or
// the entire transaction rolled back. No tools, launches, input mutations or
// notifications in fn. Yield between attempts; re-read owner and controls each
// time. SQLite handles short waits (including COMMIT) within an attempt.
export async function retryBusy<T>(fn: () => T, signal?: AbortSignal) {
  const deadline = performance.now() + contentionMs;
  for (let backoff = 40; ; backoff = Math.min(400, backoff * 2)) {
    signal?.throwIfAborted();
    try { return fn(); } catch (error) {
      if (!ledgerBusy(error) || performance.now() >= deadline) throw error;
      await delay(backoff + Math.random() * 80, undefined, { signal });
    }
  }
}

// A maintenance pass must never create, migrate or repair a ledger. A failed
// read (including SQLITE_BUSY) leaves the whole group for another day.
export function canPruneWorkers(path: string, thread: string, workers: WorkerHistory[]) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return workers.every(w => !w.owner && !w.unverified);
  if (!stat.isFile()) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("PRAGMA user_version").get()?.user_version !== migrations.length) return false;
    if (db.prepare(`SELECT 1 FROM runtimes WHERE thread=?
      UNION ALL SELECT 1 FROM assignments WHERE thread=? AND state NOT IN ('completed','failed','cancelled')
      UNION ALL SELECT 1 FROM workers w JOIN assignments a ON w.assignment=a.id
        LEFT JOIN messages m ON m.id=w.message WHERE a.thread=? AND
        (w.state IN ('queued','starting','running') OR (w.discarded=0 AND
          ((w.background=0 AND w.foregroundSettled=0) OR m.handled=0))) LIMIT 1`).get(thread, thread, thread)) return false;
    const known = db.prepare("SELECT 1 FROM assignments WHERE thread=? AND id=? AND revision>=?");
    const registered = db.prepare("SELECT 1 FROM threads WHERE id=?");
    const last = db.prepare(`SELECT state FROM workers WHERE assignment=? AND revision=? AND session=?
      ORDER BY rowid DESC LIMIT 1`);
    return workers.every(({ sessionId, owner, unverified }) => {
      // Opening the worker directly can turn its JSONL into a thread's only transcript.
      if (registered.get(sessionId)) return false;
      if (!owner) return !unverified;
      if (!known.get(thread, owner.assignment, owner.revision)) return false;
      // An owner crash leaves stale running/queued metadata. Only a reconciled
      // loss of that same invocation can override it, after assignment closure.
      return !unverified || last.get(owner.assignment, owner.revision, sessionId)?.state === "lost";
    });
  } finally { db.close(); }
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    // Set the mode before SQLite creates any journal or writes a user brief.
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid?.(), `Not a private file: ${path}`);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout=250; PRAGMA foreign_keys=ON");
      const version = () => this.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
      if (version() < migrations.length) this.write(() => {
        // Another writer may have already upgraded while we waited.
        for (const sql of migrations.slice(version())) this.db.exec(sql);
      });
      check(version() === migrations.length, "Unsupported threads.db version");
    } catch (error) { this.close(); throw error; }
  }

  close() { this.db.close(); }
  get<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined; }
  all<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as T[]; }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args).changes; }

  // All decisions and their side of the outbox commit together. Never await,
  // launch tmux, prompt the user or call Pi inside a transaction.
  write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  thread(id: string) { return this.get<Thread>("SELECT * FROM threads WHERE id=?", id); }
  worktree(thread: string) { return this.get<Worktree>("SELECT * FROM worktrees WHERE thread=?", thread); }
  holdWorktree(thread: string, reason: string) {
    this.run("UPDATE worktrees SET phase='held',error=? WHERE thread=? AND phase='preparing'", reason, thread);
  }
  runtime(id: string) { return this.get<Runtime>("SELECT * FROM runtimes WHERE thread=?", id); }
  job(id: string) {
    const job = this.get<Assignment>("SELECT * FROM assignments WHERE id=?", id);
    check(job, `No assignment ${id}`);
    return job;
  }
  anchor(thread: string, leaf: string | null) {
    this.run("UPDATE threads SET anchor=? WHERE id=? AND anchor IS NOT ?", leaf, thread, leaf);
  }
  current(thread: string) {
    return this.get<Assignment>("SELECT * FROM assignments WHERE thread=? AND state NOT IN ('completed','failed','cancelled')", thread);
  }
  children(parent: string) {
    return this.all<Assignment>(`SELECT * FROM assignments WHERE parent=? AND detached=0
      AND state NOT IN ('completed','failed','cancelled') ORDER BY priority DESC,rowid`, parent);
  }
  // Cancel removes an assignment from children() immediately, not its
  // executing processes. Keep the barrier up each cancelled, attached link.
  private outstanding(column: "id" | "thread", value: string) {
    return !!this.get(`WITH RECURSIVE owners(id) AS (
      SELECT id FROM assignments WHERE ${column}=?
      UNION ALL SELECT a.id FROM assignments a JOIN owners o ON a.parent=o.id
        WHERE a.state='cancelled' AND a.detached=0
    ) SELECT 1 FROM owners JOIN workers w ON w.assignment=owners.id
      WHERE w.state IN ('queued','starting','running') LIMIT 1`, value);
  }
  working(assignment: string) { return this.outstanding("id", assignment); }
  occupied(thread: string) { return this.outstanding("thread", thread); }
  pauses(target: string) {
    return this.all<{ issuer: string; id: string }>("SELECT issuer,id FROM pauses WHERE target=?", target);
  }
  pending(id: string) {
    return this.all<Mail>(`SELECT * FROM messages WHERE recipient=? AND handled=0
      ORDER BY CASE kind WHEN 'question' THEN 0 WHEN 'brief' THEN 1 ELSE 2 END,rowid`, id);
  }
  lineage(job: Assignment) {
    const chain = [job];
    while (job.parent) { job = this.job(job.parent); chain.unshift(job); }
    return chain;
  }
  owner(thread: string, token: string) {
    const runtime = this.runtime(thread);
    check(runtime && runtime.token === token && runtime.pid && !runtime.closing, "Not this session's active owner");
    return runtime;
  }
}
