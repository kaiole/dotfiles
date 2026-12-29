import assert from "node:assert/strict";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { nextBatch, observe, settle } from "../mail.ts";
import { claim, reconcile, recordPane, release, reserve } from "../runtime.ts";
import { bind, Store } from "../store.ts";
import { control, interrupt } from "../work.ts";
import { fixture } from "./fixture.ts";

test("private concurrent ledger, busy rollback and fenced writer generations", t => {
  const { db, path, parent, session, owner, child } = fixture(t);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const second = new Store(path);
  t.after(() => second.close());
  assert.throws(() => second.write(() => claim(second, session(parent.thread), owner(), false)), /already open/);
  assert.throws(() => db.write(() => {
    child(parent);
    assert.throws(() => second.write(() => {}), /locked/);
    throw new Error("crash");
  }), /crash/);
  assert.deepEqual(second.children(parent.id), []);
  const old = db.runtime(parent.thread)!;
  db.run("UPDATE runtimes SET birth='previous boot'");
  reconcile(second);
  const replacement = owner();
  second.write(() => claim(second, session(parent.thread), replacement, false));
  release(db, old, "late shutdown");
  assert.equal(db.runtime(parent.thread)?.token, replacement.token);
  assert.throws(() => db.owner(parent.thread, old.token));
});

test("reservation committed before launch; absent/dead panes are interrupted, never retried", t => {
  const { db, parent, child, reserve, pane, session, owner } = fixture(t);
  for (const created of [false, true]) {
    const job = child(parent, String(created));
    assert.equal(db.runtime(job.thread), undefined);
    const launch = reserve()!;
    assert.equal(reserve(), undefined);
    if (created) recordPane(db, launch, pane);
    reconcile(db, job.thread, Date.now() + 30_000);
    assert.equal(db.job(job.id).state, "interrupted");
    assert.equal(reserve(), undefined);
    assert.throws(() => claim(db, session(job.thread), owner(launch.token), true));
    assert.throws(() => control(db, db.job(job.id), "resume", false), /transcript/);
  }
});

test("handshake verifies token, stable pane, cwd, path and first saved file", t => {
  const { db, parent, child, reserve: dispatch, pane, session, owner, save } = fixture(t);
  const job = child(parent);
  const launch = dispatch()!;
  const s = session(job.thread);
  const expected = owner(launch.token);
  assert.throws(() => claim(db, s, expected, true)); // before recording pane
  recordPane(db, launch, pane);
  assert.throws(() => claim(db, s, owner(), true));
  assert.throws(() => claim(db, s, { ...expected, pane: { ...pane, window: "@2" } }, true));
  assert.throws(() => claim(db, { ...s, cwd: "/elsewhere" }, expected, true));
  claim(db, s, expected, true);
  assert.equal(db.thread(s.id)?.saved, 0);
  bind(db, s.id);
  assert.equal(db.thread(s.id)?.saved, 0);
  save(s);
  bind(db, s.id);
  assert.equal(db.thread(s.id)?.saved, 1);
  release(db, db.runtime(s.id)!, "shutdown before delivery");
  assert.equal(db.job(job.id).state, "interrupted");
  assert.throws(() => claim(db, { ...s, file: s.file + ".bak" }, owner(), false));
  writeFileSync(s.file, JSON.stringify({ type: "session", id: "unrelated", cwd: s.cwd }));
  assert.throws(() => reserve(db, db.thread(s.id)!, false), /Wrong transcript/);
  rmSync(s.file);
  assert.throws(() => reserve(db, db.thread(s.id)!, true), /ENOENT/);
});

test("a started process without a first transcript is not an editable retry", t => {
  const { db, parent, child, reserve, pane, session, owner } = fixture(t);
  const job = child(parent);
  const launch = reserve()!;
  recordPane(db, launch, pane);
  claim(db, session(job.thread), owner(launch.token), true);
  assert.ok(nextBatch(db, db.job(job.id), 0));
  release(db, db.runtime(job.thread)!, "died during first request");
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(reserve(), undefined);
  assert.throws(() => control(db, db.job(job.id), "resume", false));
});

test("result and outbox are atomic; enqueue is not receipt, receipt is not a decision", t => {
  const { db, parent, run, done, child, session, owner, reserve } = fixture(t);
  const job = run();
  assert.throws(() => db.write(() => {
    settle(db, job, { summary: "done", changes: "x", verification: "y", issues: "none" });
    throw new Error("fault");
  }), /fault/);
  assert.equal(db.job(job.id).state, "running");
  assert.deepEqual(db.pending(parent.id), []);
  done(job);
  const report = db.pending(parent.id)[0];
  const batch = nextBatch(db, parent, 0)!;
  assert.deepEqual(batch.details.ids, [report.id]);
  assert.equal(db.pending(parent.id)[0].receipt, null);
  release(db, db.runtime(parent.thread)!, "died after enqueue");
  assert.equal(db.job(parent.id).state, "interrupted");
  claim(db, session(parent.thread), owner(), false);
  control(db, db.job(parent.id), "resume", false);
  const retry = nextBatch(db, db.job(parent.id), 0)!;
  assert.ok(retry.details.ids.includes(report.id));
  const entry = { ...retry, type: "custom_message" as const, id: "saved", parentId: null, timestamp: "now" };
  observe(db, parent, [entry, { ...entry, id: "duplicate" }]);
  assert.equal(db.pending(parent.id)[0].receipt, "saved");
  const next = child(parent, "adapt");
  assert.ok(next.cause?.includes(report.id));
  release(db, db.runtime(parent.thread)!, "died before dispatch");
  claim(db, session(parent.thread), owner(), false);
  observe(db, parent, [entry]);
  assert.equal(reserve(), undefined);
  control(db, db.job(parent.id), "resume", false);
  assert.ok(!nextBatch(db, db.job(parent.id), 0)!.details.ids.includes(report.id));
  assert.equal(child(parent, "adapt").id, next.id);
  assert.throws(() => child(parent, "adapt", { brief: "different" }), /key/);
  settle(db, db.job(parent.id));
  assert.ok(!db.pending(parent.id).some(m => m.id === report.id));
  assert.equal(reserve()?.id, next.thread);
  assert.equal(reserve(), undefined);
});

test("a late first flush survives death and can be verified again at manual resume", t => {
  const { db, parent, child, reserve, attach, session, save } = fixture(t);
  const job = child(parent);
  attach(reserve()!);
  assert.equal(db.thread(job.thread)?.saved, 0);
  db.run("UPDATE runtimes SET birth='stale' WHERE thread=?", job.thread);
  reconcile(db, job.thread);
  assert.equal(db.thread(job.thread)?.saved, 1);
  assert.equal(db.job(job.id).state, "interrupted");
  const s = session(job.thread);
  writeFileSync(s.file, JSON.stringify({ type: "session", id: "other", cwd: s.cwd }));
  assert.throws(() => db.write(() => control(db, db.job(job.id), "resume", false)), /Wrong transcript/);
  db.run("UPDATE threads SET saved=0 WHERE id=?", job.thread);
  save(s);
  control(db, db.job(job.id), "resume", false);
  assert.equal(db.thread(job.thread)?.saved, 1);
  assert.equal(db.job(job.id).state, "waiting");
  assert.equal(db.job(job.id).outcome, null);
});

test("a missing receipt on the resumed branch isn't silently acknowledged", t => {
  const { db, run, done, parent, receive } = fixture(t);
  done(run());
  const entry = receive(parent);
  assert.equal(db.pending(parent.id)[0].receipt, entry.id);
  observe(db, parent, []);
  settle(db, db.job(parent.id));
  assert.equal(db.pending(parent.id)[0].receipt, null);
  assert.equal(db.job(parent.id).state, "waiting");
  const again = receive(parent);
  assert.deepEqual(again.details, entry.details);
  assert.notEqual(again.id, entry.id);
  settle(db, db.job(parent.id));
  assert.equal(db.pending(parent.id).length, 0);
});

test("a closed coordinator cannot dispatch scheduled work", t => {
  const { db, parent, child, reserve } = fixture(t);
  const job = child(parent);
  release(db, db.runtime(parent.thread)!, "exit");
  assert.equal(reserve(), undefined);
  assert.equal(db.job(job.id).attempt, 0);
});

test("Escape, interrupted edits and branch divergence do not manufacture completion", t => {
  const { db, parent, run, child, reserve } = fixture(t);
  const job = run();
  interrupt(db, job, "Escape during retry");
  assert.equal(db.job(job.id).state, "interrupted");
  assert.doesNotMatch(db.pending(parent.id)[0].content, /completed/);
  assert.equal(reserve(), undefined);
  child(parent, "queued");
  db.run("UPDATE threads SET anchor='absent' WHERE id=?", parent.thread);
  observe(db, parent, []);
  assert.equal(db.thread(parent.thread)?.diverged, 1);
  assert.throws(() => control(db, db.job(parent.id), "resume", false), /branch/);
  assert.equal(reserve(), undefined);
});
