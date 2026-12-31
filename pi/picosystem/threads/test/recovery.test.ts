import assert from "node:assert/strict";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { admit, canClose, nextBatch, observe, settle } from "../mail.ts";
import { claim, reconcile, recordPane, release, reserve } from "../runtime.ts";
import { bind, Store, verifyFile } from "../store.ts";
import { busy, control, interrupt, room, start, wait } from "../work.ts";
import { fixture } from "./fixture.ts";

test("a new ancestor checkout cannot bypass a busy editor or stale planned reservation", t => {
  const { db, dir, parent, child, reserve } = fixture(t, 3);
  const cwd = join(dir, "pkg");
  mkdirSync(cwd);
  const editor = child(parent, "editor", { cwd, checkout: cwd });
  const planned = child(parent, "planned", { cwd, checkout: cwd, planned: true });
  assert.equal(reserve()!.id, editor.thread);
  mkdirSync(join(dir, ".git"));
  const another = child(parent, "another", { cwd, checkout: dir });
  assert.equal(room(db, another, 0), false);
  control(db, db.job(editor.id), "cancel", false);
  start(db, parent, planned.id, "updated");
  assert.equal(reserve()!.id, another.thread);
  assert.match(db.job(planned.id).outcome!, /checkout changed/i);
});

test("a reserved slot cannot bypass a moved foreign editor at delivery or admission", t => {
  const { db, dir, parent, child, reserve, attach } = fixture(t, 3);
  const cwd = join(dir, "pkg");
  const marker = join(cwd, ".git");
  mkdirSync(join(dir, ".git"));
  mkdirSync(cwd);
  mkdirSync(marker);
  const other = child(parent, "editor", { cwd, checkout: cwd });
  assert.equal(reserve()!.id, other.thread);
  child(parent, "serial");
  const job = attach(reserve()!);
  rmSync(marker, { recursive: true });
  assert.equal(nextBatch(db, job, 0), undefined);
  mkdirSync(marker);
  const batch = nextBatch(db, job, 0)!;
  const entry = { ...batch, type: "custom_message" as const, id: "entry", parentId: null, timestamp: "now" };
  rmSync(marker, { recursive: true });
  assert.throws(() => admit(db, db.job(job.id), [entry]), /Checkout busy/);
});

test("claim, admission and live reuse all recheck the checkout boundary", t => {
  const { db, dir, parent, child, reserve, session, owner, pane } = fixture(t, 3);
  const cwd = join(dir, "pkg");
  const marker = join(cwd, ".git");
  mkdirSync(join(dir, ".git"));
  mkdirSync(cwd);
  mkdirSync(marker);
  const job = child(parent, "editor", { cwd, checkout: cwd });
  const launch = reserve()!;
  recordPane(db, launch, pane);
  const s = { ...session(job.thread), cwd, checkout: cwd };
  rmSync(marker, { recursive: true });
  assert.throws(() => claim(db, { ...s, checkout: dir }, owner(launch.token), true), /checkout changed/i);
  mkdirSync(marker);
  claim(db, s, owner(launch.token), true);
  writeFileSync(s.file, JSON.stringify({ type: "session", version: 3, id: s.id, cwd }) + "\n");
  const batch = nextBatch(db, db.job(job.id), 0)!;
  rmSync(marker, { recursive: true });
  const entry = { ...batch, type: "custom_message" as const, id: "entry", parentId: null, timestamp: "now" };
  assert.throws(() => admit(db, db.job(job.id), [entry]), /checkout changed/i);
  control(db, db.job(job.id), "cancel", false);
  release(db, db.runtime(job.thread)!, "offline");
  assert.throws(() => child(parent, "reuse", { cwd, checkout: dir, reuse: job.thread }), /checkout changed/i);

  mkdirSync(marker);
  claim(db, s, owner(), false);
  const reuse = child(parent, "live", { cwd, checkout: cwd, reuse: job.thread });
  rmSync(marker, { recursive: true });
  assert.equal(reserve(), undefined);
  assert.match(db.job(reuse.id).outcome!, /checkout changed/i);
  assert.equal(db.pending(reuse.id).length, 0);

  // Coordinator already active when its own checkout boundary changes.
  db.run("UPDATE threads SET cwd=?,checkout=? WHERE id=?", cwd, dir, parent.thread);
  busy(db, parent);
  mkdirSync(marker);
  const serial = child(parent, "serial", { cwd, checkout: cwd });
  assert.equal(reserve(), undefined);
  wait(db, parent, "children");
  assert.equal(reserve()!.id, serial.thread);
});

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

test("a removed or headerless transcript cannot publish success or auto-close", t => {
  const { db, parent, run, done } = fixture(t);
  const child = run();
  writeFileSync(db.thread(child.thread)!.file!, '{"type":"message"}\n');
  done(child);
  assert.equal(db.job(child.id).state, "interrupted");
  assert.match(db.pending(parent.id)[0].content, /Cannot verify transcript/);

  release(db, db.runtime(child.thread)!, "exit");
  const next = run(parent, "next");
  done(next);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", next.thread);
  const close = () => canClose(db, next.thread, db.runtime(next.thread)!.token);
  assert.ok(close());
  rmSync(db.thread(next.thread)!.file!);
  assert.throws(close, /ENOENT/);
});

test("a cancelled worker can close only once drained, with its own transcript, even after checkout removal", t => {
  const { db, parent, run, child, dir } = fixture(t);
  const job = run();
  const token = db.runtime(job.thread)!.token;
  const close = () => canClose(db, job.thread, token);
  control(db, job, "cancel", false);
  assert.ok(!close());
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  assert.ok(!close());
  db.run("UPDATE assignments SET slot=0 WHERE id=?", job.id);
  assert.ok(close());
  const cwd = dir + "/removed-worktree";
  db.run("UPDATE threads SET cwd=? WHERE id=?", cwd, job.thread);
  const thread = db.thread(job.thread)!;
  assert.throws(close, /Wrong transcript/);
  writeFileSync(thread.file!, JSON.stringify({ type: "session", id: job.thread, cwd }));
  assert.throws(() => verifyFile(thread), /ENOENT/); // never permit a launch from the missing checkout
  assert.ok(close());
  child(parent, "another", { reuse: job.thread, cwd });
  assert.ok(!close());
});

test("withdrawn first launches can close, but never a pinned or manually opened session", t => {
  const { db, parent, child, reserve, pane, owner, session } = fixture(t);
  const job = child(parent);
  const spec = reserve()!;
  recordPane(db, spec, pane);
  control(db, db.job(job.id), "cancel", false);
  claim(db, session(job.thread), owner(spec.token), true);
  const close = () => canClose(db, job.thread, spec.token);
  assert.ok(close());
  db.run("UPDATE threads SET pinned=1 WHERE id=?", job.thread);
  assert.ok(!close());
  control(db, job, "release", false);
  db.run("UPDATE runtimes SET auto=0 WHERE thread=?", job.thread);
  assert.ok(!close());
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
  assert.equal(db.job(job.id).state, "planned");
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

test("a reserved window still needs its coordinator at first admission, but not for nested work", t => {
  const { db, parent, child, reserve, attach, receive, session, owner } = fixture(t);
  const job = child(parent);
  const launch = reserve()!;
  control(db, parent, "pause", false);
  assert.equal(db.job(job.id).slot, 0);
  const live = attach(launch);
  assert.equal(nextBatch(db, live, 0), undefined);
  control(db, db.job(parent.id), "resume", false);
  control(db, db.job(parent.id), "interrupt", false);
  assert.equal(nextBatch(db, live, 0), undefined);
  control(db, db.job(parent.id), "resume", false);
  const close = () => release(db, db.runtime(parent.thread)!, "exit");
  close();
  assert.equal(nextBatch(db, live, 0), undefined);
  claim(db, session(parent.thread), owner(), false);
  assert.match(receive(job).content, /New assignment/);
  const nested = child(job);
  settle(db, db.job(job.id));
  close();
  assert.equal(reserve(job)?.id, nested.thread);
});

test("scope correction at project trust retires the old brief and requires fresh preparation", t => {
  const { db, parent, child, reserve, attach, receive } = fixture(t);
  const job = child(parent, "obsolete");
  const launch = reserve()!;
  control(db, db.job(job.id), "scope", true, "Read only");
  const live = attach(launch);
  assert.equal(live.state, "planned");
  assert.equal(live.slot, 0);
  assert.equal(nextBatch(db, live, 0), undefined);
  assert.match(receive(parent).content, /thread_start/);
  start(db, parent, job.id, "Review only");
  settle(db, db.job(parent.id));
  assert.equal(reserve(), undefined); // the original window is still available
  const batch = receive(job);
  assert.match(batch.content, /Review only/);
  assert.doesNotMatch(batch.content, /do obsolete/);
  assert.equal(batch.details.ids.length, 1);
  assert.equal(db.job(job.id).source, "interactive tree correction");
});

test("an interrupted reservation cannot borrow admission from a reused transcript", t => {
  const { db, parent, run, done, child, reserve } = fixture(t);
  const previous = run();
  done(previous);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", previous.thread);
  const job = child(parent, "obsolete", { reuse: previous.thread });
  reserve();
  assert.equal(db.job(job.id).attempt, 1);
  assert.equal(db.job(job.id).admitted, 0);
  interrupt(db, db.job(job.id), "Stopped at a draft");
  assert.throws(() => control(db, db.job(job.id), "detach", false), /started/);
  control(db, db.job(job.id), "scope", true, "Read only");
  release(db, db.runtime(parent.thread)!, "offline");
  control(db, db.job(job.id), "resume", false);
  assert.equal(db.job(job.id).state, "planned");
  assert.equal(nextBatch(db, db.job(job.id), 0), undefined);
  assert.deepEqual(db.pending(job.id), []);
  assert.equal(db.job(previous.id).admitted, 1);
});

test("an enqueue without a receipt never admits a reused child or revives an obsolete brief", t => {
  const { db, parent, run, done, child, reserve } = fixture(t);
  const previous = run();
  done(previous);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", previous.thread);
  const job = child(parent, "obsolete", { reuse: previous.thread });
  reserve();
  assert.ok(nextBatch(db, db.job(job.id), 0));
  // No Pi message reached the branch. The failed sender disappeared.
  release(db, db.runtime(job.thread)!, "failed enqueue");
  control(db, db.job(job.id), "scope", true, "Read only");
  release(db, db.runtime(parent.thread)!, "offline");
  control(db, db.job(job.id), "resume", false);
  assert.equal(db.job(job.id).state, "planned");
  assert.deepEqual(db.pending(job.id), []);
  assert.equal(nextBatch(db, db.job(job.id), 0), undefined);
});

test("a live reused pane must still have the right transcript at recovery and first delivery", t => {
  const { db, parent, run, done, child, reserve, session, save } = fixture(t);
  const previous = run();
  done(previous);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", previous.thread);
  const job = child(parent, "new", { reuse: previous.thread });
  reserve();
  interrupt(db, db.job(job.id), "stopped");
  const s = session(job.thread);
  rmSync(s.file);
  const resume = () => db.write(() => control(db, db.job(job.id), "resume", false));
  assert.throws(resume, /ENOENT/);
  save(s);
  resume();
  start(db, parent, job.id, "new plan");
  reserve();
  writeFileSync(s.file, '{"type":"message"}\n');
  assert.equal(nextBatch(db, db.job(job.id), 0), undefined);
  assert.equal(db.job(job.id).state, "interrupted");
});

test("a dead coordinator cannot admit a reserved brief between reconciliation sweeps", t => {
  const { db, parent, child, reserve, attach } = fixture(t);
  child(parent);
  const job = attach(reserve()!);
  db.run("UPDATE runtimes SET birth='previous boot' WHERE thread=?", parent.thread);
  assert.equal(nextBatch(db, job, 0), undefined);
  assert.equal(db.job(job.id).admitted, 0);
});

test("breaking the transcript while waiting leaves received mail unresolved and blocks dispatch", t => {
  const { db, parent, run, done, receive, child, reserve } = fixture(t);
  done(run());
  const report = receive(parent);
  child(parent, "next");
  rmSync(db.thread(parent.thread)!.file!);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "interrupted");
  assert.equal(db.pending(parent.id)[0].receipt, report.id);
  assert.equal(reserve(), undefined);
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
