import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { admit, nextBatch, observe, projectMail, settle } from "../mail.ts";
import { claim, dispatch, recordPane, type Launch, type Session } from "../runtime.ts";
import { Store, type Assignment } from "../store.ts";
import { processIdentity } from "../tmux.ts";
import { create, root, wait, type Brief } from "../work.ts";

export function fixture(t: TestContext, capacity = 1) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thread-")));
  const path = join(dir, "threads.db");
  const db = new Store(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pane = { server: "/unused,1,1", session: "$1", window: "@1", pane: "%1" };
  function session(id = randomUUID() as string): Session {
    return { id, file: join(dir, `${id}.jsonl`), name: "test", cwd: dir, checkout: dir };
  }
  function save(s: Session) {
    writeFileSync(s.file, JSON.stringify({ type: "session", version: 3, id: s.id, cwd: dir }) + "\n");
  }
  const owner = (token = randomUUID() as string) => ({ pid: process.pid, birth: processIdentity(process.pid)!, token, pane });
  function coordinator() {
    const s = session();
    save(s);
    claim(db, s, owner(), false);
    const job = root(db, s.id, "Only offline checks; no push", "interactive input", capacity);
    wait(db, job, "children");
    return db.job(job.id);
  }
  const parent = coordinator();
  const child = (job: Assignment, key = "work", opts?: Partial<Brief>) => create(db, job,
    { key, name: key, brief: `do ${key}`, cwd: dir, checkout: dir, ...opts });
  const reserve = (job = parent, limit = 0) => db.write(() => dispatch(db, db.job(job.id), limit));
  function attach(spec: Launch) {
    recordPane(db, spec, pane);
    const s = session(spec.id);
    claim(db, s, owner(spec.token), true);
    save(s);
    return db.current(s.id)!;
  }
  function receive(job: Assignment, limit = 0, history: SessionEntry[] = []) {
    const batch = db.write(() => nextBatch(db, db.job(job.id), limit));
    if (!batch) throw new Error("Expected delivery");
    const entry = { ...batch, type: "custom_message", id: randomUUID(), parentId: null, timestamp: new Date().toISOString() } satisfies SessionEntry;
    db.write(() => {
      const live = db.job(job.id);
      const branch = [...history, entry];
      if (!live.admitted) admit(db, live, branch);
      observe(db, live, branch);
    });
    const [delivered] = projectMail(db, job.thread, [{ ...batch, role: "custom", timestamp: Date.now() }]);
    assert(delivered.role === "custom" && typeof delivered.content === "string");
    return { ...entry, content: delivered.content };
  }
  function run(job = parent, key = "work", opts?: Partial<Brief>) {
    child(job, key, opts);
    const live = attach(reserve(job)!);
    receive(live);
    return db.job(live.id);
  }
  function done(job: Assignment) {
    db.write(() => settle(db, db.job(job.id), { summary: "done", changes: "none", verification: "checked", issues: "none" }));
  }
  return { db, dir, path, parent, coordinator, child, reserve, attach, receive, run, done, session, save, owner, pane };
}
