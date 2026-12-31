import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { canClose, delivery, nextBatch, pendingWork, projectMail, runningBatch, settle } from "../mail.ts";
import { reconcile, release } from "../runtime.ts";
import { canPruneWorkers, Store, type Assignment, type Worker } from "../store.ts";
import { describe, nestedCounts } from "../ui.ts";
import { busy, cancel, control, pause, pauseTicket, resumePause, room, wait } from "../work.ts";
import { Workers } from "../workers.ts";
import { fixture } from "./fixture.ts";

function setup(t: TestContext) {
  const f = fixture(t, 3);
  const { parent, db, dir } = f;
  const pool = (job: Assignment) => new Workers(db, job.thread, db.runtime(job.thread)!.token, assert.fail);
  const workers = pool(parent);
  busy(db, parent);
  const binding = workers.binding(parent);
  const spec = { name: "test", agent: "workspace", cwd: dir, sessionId: "worker-session", background: true, writable: true };
  const rows = () => db.all<Worker>("SELECT * FROM workers ORDER BY rowid");
  return { ...f, pool, workers, binding, spec, rows };
}

test("retention waits for the owner, assignment, worker and delivery to settle", async t => {
  const { db, path, parent, binding, spec, receive } = setup(t);
  const worker = { owner: binding.owner, sessionId: spec.sessionId, unverified: false };
  const eligible = () => canPruneWorkers(path, parent.thread, [worker]);
  assert.equal(canPruneWorkers(path + ".missing", parent.thread, [worker]), false);
  assert.equal(canPruneWorkers(path, "unregistered", []), true);
  const lease = await binding.enqueue(spec);
  assert.ok(lease.admit());
  settle(db, db.job(parent.id));
  await lease.finish("done", "ready");
  assert.equal(eligible(), false);
  receive(parent);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "completed");
  assert.equal(eligible(), false); // still open
  release(db, db.runtime(parent.thread)!, "closed");
  assert.equal(eligible(), true);
  assert.equal(canPruneWorkers(path, parent.thread, [{ ...worker, owner: { assignment: "unknown", revision: 1 } }]), false);
  assert.equal(canPruneWorkers(path, "other", [{ sessionId: parent.thread, unverified: false }]), false);
  db.run("UPDATE messages SET handled=0 WHERE kind='worker'");
  assert.equal(eligible(), false);
  db.run("UPDATE messages SET handled=1");
  db.run("UPDATE workers SET state='running'");
  assert.equal(eligible(), false);
  worker.unverified = true;
  db.run("UPDATE workers SET state='done'");
  assert.equal(eligible(), false);
  db.run("UPDATE workers SET state='lost',discarded=1");
  assert.equal(eligible(), true);
  worker.sessionId = "other";
  assert.equal(eligible(), false);
  worker.sessionId = spec.sessionId;
  db.run("UPDATE assignments SET state='interrupted'");
  assert.equal(eligible(), false);
});

test("a v3 ledger upgrades in place without changing existing assignments", t => {
  const { db, path, parent } = fixture(t);
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE assignments DROP COLUMN model; ALTER TABLE assignments DROP COLUMN thinking");
  old.exec("DROP TABLE worktrees; DROP TABLE workers; ALTER TABLE assignments DROP COLUMN workerLimit; PRAGMA user_version=3");
  old.close();
  const upgraded = new Store(path);
  try {
    assert.deepEqual(upgraded.job(parent.id), db.job(parent.id));
    assert.equal(upgraded.job(parent.id).workerLimit, 32);
    assert.equal(upgraded.working(parent.id), false);
  } finally { upgraded.close(); }
});

test("real writer contention retries enqueue, FIFO admission and PID registration without duplicates", async t => {
  const { path, binding, spec, rows } = setup(t);
  const lock = new Store(path);
  t.after(() => lock.close());
  const pending = lock.write(() => binding.enqueue(spec));
  const lease = await pending;
  assert.equal(lock.write(() => lease.admit()), false);
  assert.equal(rows()[0].state, "queued");
  assert.ok(lease.admit());
  const registration = lock.write(() => lease.started(process.pid));
  assert.equal(rows()[0].state, "starting");
  await registration;
  assert.deepEqual(rows().map(w => [w.state, w.pid]), [["running", process.pid]]);
});

test("contention retries abort and a busy FIFO head eventually fails rather than parking forever", async t => {
  const { path, binding, spec, rows } = setup(t);
  const lock = new Store(path);
  t.after(() => lock.close());
  const stop = new AbortController();
  const pending = lock.write(() => binding.enqueue(spec, stop.signal));
  stop.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(rows(), []);
  const lease = await binding.enqueue(spec);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  lock.write(() => {
    assert.equal(lease.admit(), false);
    now += 16_000;
    assert.throws(() => lease.admit(), /locked/);
  });
  assert.equal(rows()[0].state, "queued");
});

test("distinct results for the same name use branch receipts and final processing, not process counts", async t => {
  const { db, parent, spec, binding, rows, receive } = setup(t);
  const first = await binding.enqueue(spec);
  const other = await binding.enqueue({ ...spec, name: "still-running" });
  assert.ok(first.admit() && other.admit());
  await first.started(process.pid);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "waiting");
  assert.equal(db.job(parent.id).slot, 0);
  await first.finish("done", "answer one");
  assert.ok(binding.pending());
  assert.match(describe(db, parent, true), /test .*done · unread/);
  const one = receive(parent);
  assert.match(one.content, /answer one/);
  assert.equal(binding.pending(), false);
  assert.ok(pendingWork(db, parent));
  assert.match(describe(db, parent, true), /test .*done · received/);
  const continued = await binding.enqueue(spec);
  assert.ok(continued.admit());
  await continued.finish("failed", "answer two");
  assert.match(runningBatch(db, db.job(parent.id))!.content, /answer two/);
  await other.finish("cancelled", "cancelled third");
  assert.equal(db.working(parent.id), false);
  assert.ok(pendingWork(db, parent));
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "waiting");
  const rest = receive(parent, 0, [one]);
  assert.doesNotMatch(rest.content, /answer one/);
  assert.match(rest.content, /answer two.*cancelled third/s);
  assert.equal(new Set(rows().map(w => w.message)).size, 3);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "completed");
  assert.equal(describe(db, parent, true).match(/processed/g)?.length, 3);
});

test("user and subtree pauses stop queued workers and fence the last pre-launch race", async t => {
  const { db, parent, binding, spec, rows } = setup(t);
  const first = await binding.enqueue(spec);
  const queued = await binding.enqueue({ ...spec, name: "queued" });
  assert.ok(first.admit());
  await first.started(process.pid);
  control(db, parent, "pause", false);
  await first.finish("done", "parked answer");
  assert.equal(queued.admit(), false);
  assert.equal(rows()[1].state, "queued");
  assert.equal(runningBatch(db, db.job(parent.id)), undefined);
  assert.match(describe(db, parent, true), /parked answer/);
  const status = describe(db, parent, false);
  assert.match(status, /done · unread/);
  assert.doesNotMatch(status, /parked answer/); // no second delivery channel via thread_status
  await assert.rejects(binding.enqueue(spec), /paused/);
  control(db, db.job(parent.id), "resume", false);
  pause(db, parent);
  assert.equal(queued.admit(), false);
  assert.equal(delivery(db, parent), undefined);
  resumePause(db, parent, pauseTicket(db, parent));
  assert.ok(queued.admit());
  pause(db, parent);
  await assert.rejects(queued.started(process.pid), /paused/);
  await queued.finish("failed", "not started");
  resumePause(db, parent, pauseTicket(db, parent));
  assert.match(runningBatch(db, db.job(parent.id))!.content, /parked answer.*not started/s);
});

test("the root's cap counts reservations across owners, not queued calls or other trees", async t => {
  const { db, parent, binding, spec, run, pool, coordinator } = setup(t);
  const child = run(parent, "peer", { parallel: true });
  db.run("UPDATE assignments SET workerLimit=1 WHERE id=?", parent.id);
  const first = await binding.enqueue(spec);
  const other = await pool(child).binding(child).enqueue(spec);
  assert.ok(first.admit());
  assert.equal(other.admit(), false);
  await first.started(process.pid);
  assert.equal(other.admit(), false);
  const separate = coordinator();
  busy(db, { ...separate, parallel: 1 });
  const reader = await pool(separate).binding(separate).enqueue({ ...spec, writable: false });
  assert.ok(reader.admit());
  await first.finish("done", "available");
  assert.ok(other.admit());
});

test("a parallel worker must not carry a stale checkout exemption through its launch gate", async t => {
  const { db, parent, dir, binding, spec, child, reserve } = setup(t);
  const cwd = join(dir, "pkg");
  mkdirSync(join(dir, ".git"));
  mkdirSync(cwd);
  db.run("UPDATE assignments SET parallel=1 WHERE id=?", parent.id);
  const first = await binding.enqueue({ ...spec, cwd });
  const second = await binding.enqueue({ ...spec, cwd, name: "starting" });
  assert.ok(first.admit() && second.admit());
  await first.started(process.pid);
  mkdirSync(join(cwd, ".git"));
  await assert.rejects(second.started(process.pid), /checkout changed/i);
  await second.finish("failed", "checkout changed");
  const job = child(parent, "serial", { cwd, checkout: cwd });
  assert.equal(reserve(), undefined);
  await first.finish("done", "finished");
  assert.equal(reserve()!.id, job.thread);
});

test("checkout exclusion works both ways, including override cwd and an idle owner", async t => {
  const { db, parent, spec, dir, binding, child, reserve } = setup(t);
  const cwd = join(dir, "elsewhere");
  mkdirSync(cwd);
  const dest = { cwd, checkout: cwd };
  const active = child(parent, "editor", dest);
  assert.equal(reserve()!.id, active.thread);
  const writer = await binding.enqueue({ ...spec, cwd });
  assert.throws(() => writer.admit(), /Checkout busy/);
  await writer.finish("failed", "busy");
  const reader = await binding.enqueue({ ...spec, cwd, writable: false });
  assert.ok(reader.admit());
  cancel(db, db.job(active.id), false, parent);
  const worker = await binding.enqueue({ ...spec, cwd });
  assert.ok(worker.admit());
  await worker.started(process.pid);
  wait(db, parent, "children");
  const next = child(parent, "serial", dest);
  assert.equal(reserve(), undefined);
  assert.equal(room(db, next, 0), false);
  assert.ok(room(db, { ...next, parallel: 1 }, 0));
  await worker.finish("done", "finished");
  assert.equal(reserve()!.id, next.thread);
});

test("a corrected scope invalidates both pending and late results, even if the owner was idle", async t => {
  const { db, workers, parent, spec, binding, rows } = setup(t);
  const ready = await binding.enqueue(spec);
  const running = await binding.enqueue(spec);
  const queued = await binding.enqueue(spec);
  assert.ok(ready.admit() && running.admit());
  await running.started(process.pid);
  await ready.finish("done", "old");
  wait(db, parent, "children");
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", parent.thread);
  control(db, db.job(parent.id), "scope", true, "corrected");
  workers.check(db.job(parent.id));
  assert.ok(running.signal.aborted && queued.signal.aborted);
  assert.throws(() => queued.admit(), /stopped/);
  assert.throws(() => db.write(() => control(db, db.job(parent.id), "resume", false)), /workers/);
  assert.equal(await running.finish("done", "late"), false);
  await queued.finish("cancelled", "stopped");
  assert.ok(rows().every(w => w.discarded));
  assert.equal(binding.pending(), false);
  control(db, db.job(parent.id), "resume", false);
  const mail = nextBatch(db, db.job(parent.id), 0)!;
  assert.doesNotMatch(mail.content, /old|late|stopped/);
  await assert.rejects(binding.enqueue(spec), /stopped/);
});

test("worker cancellation must drain before session reuse or automatic close", async t => {
  const { parent, db, pool, run, spec, child } = setup(t);
  const job = run(parent, "child", { parallel: true });
  const workers = pool(job);
  const lease = await workers.binding(job).enqueue(spec);
  assert.ok(lease.admit());
  wait(db, job, "children");
  const token = db.runtime(job.thread)!.token;
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  cancel(db, db.job(job.id), false);
  workers.check(db.current(job.thread));
  assert.ok(lease.signal.aborted);
  assert.equal(canClose(db, job.thread, token), false);
  assert.throws(() => child(parent, "next", { reuse: job.thread }), /busy/);
  await lease.finish("cancelled", "no delivery");
  assert.equal(canClose(db, job.thread, token), true);
  assert.equal(db.pending(job.id).some(m => m.kind === "worker"), false);
  child(parent, "next", { reuse: job.thread });
});

test("mixed mail proposed before revocation hides only retired answers on subsequent requests", async t => {
  const { db, parent, spec, binding, run, done } = setup(t);
  const child = run(parent, "review", { parallel: true });
  done(child);
  const worker = await binding.enqueue(spec);
  assert.ok(worker.admit());
  await worker.finish("done", "obsolete content");
  const proposed = runningBatch(db, db.job(parent.id))!;
  const messages = [{ role: "custom" as const, timestamp: 0, ...proposed }];
  assert.equal(projectMail(db, parent.thread, messages), messages);
  control(db, db.job(parent.id), "revoke", false);
  const after = JSON.stringify(projectMail(db, parent.thread, messages));
  assert.doesNotMatch(after, /obsolete content/);
  assert.match(after, /completed:.*done/);
  assert.match(after, /discarded/);
});

test("a scope change masks a completed foreground sibling still in Pi's tool batch, not settled history", async t => {
  const { db, parent, spec, binding } = setup(t);
  async function answer(text: string) {
    const lease = await binding.enqueue({ ...spec, background: false });
    assert.ok(lease.admit());
    assert.ok(await lease.finish("done", text));
    return {
      role: "toolResult" as const, timestamp: 0, toolCallId: lease.id, toolName: "subagent", isError: false,
      content: [{ type: "text" as const, text }], details: { threadWorker: lease.id, other: text },
    };
  }
  const first = await answer("settled text");
  const sibling = await binding.enqueue(spec);
  settle(db, db.job(parent.id));
  busy(db, db.job(parent.id));
  const second = await answer("stale text");
  const messages = [first, second];
  assert.equal(projectMail(db, parent.thread, messages), messages);
  control(db, db.job(parent.id), "scope", true, "new scope");
  await sibling.finish("cancelled", "stopped");
  const projected = projectMail(db, parent.thread, messages);
  assert.equal(projected[0], first);
  assert.doesNotMatch(JSON.stringify(projected), /stale text/);
  assert.match(JSON.stringify(projected[1]), /discarded/);
});

test("cancelled nested workers still bar completion and issue a final drain update", async t => {
  const { db, parent, spec, pool, run, receive } = setup(t);
  const top = run(parent, "supervisor", { parallel: true });
  const leaf = run(top, "writer", { parallel: true });
  const lease = await pool(leaf).binding(leaf).enqueue(spec);
  assert.ok(lease.admit());
  assert.deepEqual(nestedCounts(db, parent.id), ["1 nested", "↳ 1 worker"]);
  assert.deepEqual(nestedCounts(db, leaf.id), []); // local, not nested
  cancel(db, top, true);
  assert.deepEqual(nestedCounts(db, parent.id), ["↳ 1 worker"]);
  wait(db, parent, "children");
  const report = receive(parent);
  assert.match(report.content, /cancelled/);
  assert.ok(pendingWork(db, parent));
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "waiting");
  assert.equal(await lease.finish("cancelled", "abandoned"), false);
  assert.deepEqual(nestedCounts(db, parent.id), []);
  assert.match(receive(parent).content, /workers have stopped/);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "completed");
});

test("human starts cannot bypass a foreign worker reservation or lend a dialog's checkout", async t => {
  const { db, binding, spec, coordinator } = setup(t);
  const other = coordinator();
  wait(db, other, "user");
  const denied = await binding.enqueue(spec);
  assert.throws(() => denied.admit(), /Checkout busy/);
  await denied.finish("failed", "busy");
  wait(db, other, "children");
  const worker = await binding.enqueue(spec);
  assert.ok(worker.admit());
  assert.throws(() => busy(db, other), /Checkout busy/);
  await worker.finish("done", "done");
  busy(db, other);
});

test("a failed terminal write retires the reservation on the next writable tick, without publishing", async t => {
  const { db, parent, spec, rows } = setup(t);
  const faults: string[] = [];
  const pool = new Workers(db, parent.thread, db.runtime(parent.thread)!.token, m => faults.push(m));
  const binding = pool.binding(parent);
  const worker = await binding.enqueue(spec);
  assert.ok(worker.admit());
  const write = t.mock.method(db, "write", () => { throw new Error("write failed"); });
  await assert.rejects(worker.finish("done", "unconfirmed"), /write failed/);
  write.mock.restore();
  assert.equal(faults.length, 1);
  assert.ok(db.working(parent.id));
  await assert.rejects(binding.enqueue(spec), /stopped/);
  pool.recover();
  assert.equal(rows()[0].state, "lost");
  assert.equal(db.working(parent.id), false);
  assert.equal(db.job(parent.id).state, "interrupted");
  assert.equal(db.pending(parent.id).length, 0);
});

test("unknown live orphans retain their checkout; a mismatched PID birth never authorizes a signal", async t => {
  const { db, parent, spec, binding, rows, coordinator } = setup(t);
  const other = coordinator();
  const active = await binding.enqueue(spec);
  await binding.enqueue(spec); // queued, never acquired a launch gate
  assert.ok(active.admit());
  await active.started(process.pid);
  wait(db, parent, "children");
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", parent.thread);
  release(db, db.runtime(parent.thread)!, "gone");
  assert.equal(db.job(parent.id).state, "interrupted");
  reconcile(db);
  assert.deepEqual(rows().map(w => w.state), ["running", "lost"]);
  assert.equal(room(db, other, 0), false);
  db.run("UPDATE workers SET birth='previous generation' WHERE state='running'");
  reconcile(db);
  assert.equal(rows()[0].state, "lost");
  assert.ok(room(db, other, 0));
});
