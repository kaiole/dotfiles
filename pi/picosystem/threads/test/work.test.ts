import assert from "node:assert/strict";
import { test } from "node:test";
import { canClose, nextBatch, pendingWork, settle } from "../mail.ts";
import { busy, cancel, checkAction, control, finish, held, interrupt, pause, permit, post, scope, start, takeOver, touch, wait } from "../work.ts";
import { fixture } from "./fixture.ts";

test("a planned selection survives dispatch and a decision key cannot change it", t => {
  const { db, parent, child, reserve, attach } = fixture(t);
  const selection = { model: "test/one", thinking: "high" };
  const job = child(parent, "selected", { ...selection, planned: true });
  assert.equal(child(parent, "selected", selection).id, job.id);
  for (const other of [{ ...selection, model: "test/two" }, { ...selection, thinking: "low" }, {}]) {
    assert.throws(() => child(parent, "selected", other), /already taken/);
  }
  start(db, parent, job.id, "prepared");
  const live = attach(reserve()!);
  assert.equal(live.model, selection.model);
  assert.equal(live.thinking, selection.thinking);
});

test("nested delegation at capacity 1: questions and reports release and reacquire a slot", t => {
  const { db, parent, run, child, reserve, attach, receive, done } = fixture(t);
  const lead = run();
  const leaf = child(lead);
  assert.equal(reserve(lead), undefined);
  settle(db, lead);
  assert.equal(db.job(lead.id).wait, "children");
  const live = attach(reserve(lead)!);
  receive(live);
  const q = post(db, live, lead.id, "question", "Which target?");
  wait(db, live, "parent");
  settle(db, db.job(leaf.id));
  assert.match(String(receive(lead).content), /Which target/);
  const reply = () => post(db, lead, leaf.id, "reply", "offline", q);
  assert.equal(reply(), reply());
  assert.throws(() => post(db, parent, leaf.id, "reply", "wrong", q));
  assert.equal(nextBatch(db, db.job(leaf.id), 0), undefined);
  settle(db, db.job(lead.id));
  assert.match(String(receive(leaf).content), /offline/);
  done(leaf);
  assert.equal(pendingWork(db, lead), true);
  receive(lead);
  done(lead);
  receive(parent);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "completed");
});

test("a parent blocker needs its own reply before batch truncation, not an unrelated update", t => {
  const { db, parent, run, receive } = fixture(t);
  const job = run();
  const old = post(db, job, parent.id, "question", "old");
  post(db, parent, job.id, "reply", "old answer", old);
  const q = post(db, job, parent.id, "question", "current");
  wait(db, job, "parent");
  for (let n = 0; n < 6; n++) post(db, parent, job.id, "update", `update ${n}`);
  assert.equal(nextBatch(db, db.job(job.id), 0), undefined);
  const reply = post(db, parent, job.id, "reply", "new answer", q);
  const batch = receive(job);
  assert.equal(batch.details.ids[0], reply);
  assert.equal(batch.details.ids.length, 4);
});

test("stopping without a response preserves the question and surfaces an interruption", t => {
  const { db, parent, run, receive } = fixture(t);
  const child = run();
  const q = post(db, child, parent.id, "question", "which one?");
  wait(db, child, "parent");
  receive(parent);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).state, "interrupted");
  assert.ok(db.job(parent.id).outcome?.includes(q));
  assert.equal(db.pending(parent.id)[0].id, q);
});

test("a coordinator withdrawing unstarted work gets a tool result, not a second wakeup", t => {
  const { db, parent, child, reserve, coordinator } = fixture(t);
  const planned = child(parent, "plan", { planned: true });
  const reserved = child(parent, "reserved");
  const queued = child(parent, "queued");
  assert.equal(reserve()?.id, reserved.thread);
  pause(db, parent, queued.id);
  const other = coordinator();
  assert.throws(() => cancel(db, queued, false, other), /Not your child/);
  for (const job of [planned, queued, reserved]) {
    const outcome = db.write(() => cancel(db, db.job(job.id), false, parent));
    assert.equal(outcome, "Never started");
    assert.equal(db.job(job.id).outcome, outcome);
    assert.equal(db.job(job.id).state, "cancelled");
    assert.equal(db.job(job.id).slot, 0);
    assert.deepEqual(db.pauses(job.id), []);
  }
  assert.deepEqual(db.pending(parent.id), []);
  assert.equal(pendingWork(db, parent), false);
  assert.equal(nextBatch(db, parent, 0), undefined);
});

test("interrupting a plan before dispatch doesn't turn its cancellation into an in-flight warning", t => {
  const { db, parent, child } = fixture(t);
  const job = child(parent);
  interrupt(db, job, "Stopped before dispatch");
  const [notice] = db.pending(parent.id);
  cancel(db, db.job(job.id), false, parent);
  assert.equal(db.job(job.id).outcome, "Never started");
  assert.deepEqual(db.pending(parent.id), [notice]);
});

test("human cancellation wakes the parent; admitted work still warns about in-flight changes", t => {
  const { db, parent, child, run, receive } = fixture(t);
  const queued = child(parent);
  control(db, queued, "cancel", false);
  const active = run(parent, "active", { parallel: true });
  const leaf = child(active);
  assert.throws(() => cancel(db, active, false, parent), /subtree/);
  cancel(db, active, true, parent);
  assert.equal(db.job(leaf.id).state, "cancelled");
  assert.equal(db.job(active.id).slot, 1);
  const batch = receive(parent);
  assert.equal(batch.details.ids.length, 2);
  assert.match(batch.content, /cancelled: Never started/);
  assert.match(batch.content, /cancelled: Abandoned; check for in-flight changes/);
});

test("takeover requires a stopped direct child and a received report, and records evidence without granting authority", t => {
  const { db, parent, coordinator, run, child, receive } = fixture(t);
  const job = run();
  const evidence = "Reviewed the diff, found no running processes, finished offline checks";
  const retire = (owner = parent, note = evidence) => db.write(() => takeOver(db, owner, job.id, note));
  assert.throws(() => retire(), /direct interrupted/);
  permit(db, job, "exact", "from human", true);
  interrupt(db, job, "ledger failure");
  assert.throws(() => retire(), /stop/);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  db.run("UPDATE assignments SET slot=0 WHERE id=?", job.id);
  assert.throws(() => retire(coordinator()), /direct interrupted/);
  assert.throws(() => retire(parent, "  "), /Describe/);
  assert.throws(() => retire(), /report/);
  receive(parent);
  const grandchild = child(job, "leaf", { planned: true });
  assert.throws(() => retire(), /assignments first/);
  cancel(db, grandchild, false, job);
  control(db, db.job(job.id), "pause", true);
  assert.throws(() => retire(), /Human stop/);
  db.run("UPDATE assignments SET subtree=0 WHERE id=?", job.id);
  retire();
  assert.throws(() => retire(), /direct interrupted/);
  assert.equal(db.current(job.thread), undefined);
  assert.equal(db.job(job.id).state, "cancelled");
  assert.ok(db.job(job.id).outcome!.includes(evidence));
  assert.match(db.job(job.id).outcome!, /ledger failure/);
  assert.match(checkAction(db, parent, "exact")!, /one-use/);
  assert.equal(db.pending(parent.id).length, 1);
  assert.equal(pendingWork(db, parent), false);
});

test("takeover never overrides a local stop, explicit interruption or later revocation", t => {
  const { db, parent, run, receive } = fixture(t);
  for (const action of ["escape", "interrupt", "revoke", "scope"] as const) {
    const job = run(parent, action, { parallel: true });
    db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
    interrupt(db, job, action === "escape" ? "Stopped locally" : "lost");
    receive(parent);
    if (action !== "escape") control(db, db.job(job.id), action, true, "new scope");
    assert.throws(() => takeOver(db, parent, job.id, "checked"), /Human stop/);
    assert.equal(db.job(job.id).state, "interrupted");
    wait(db, parent, "children");
  }
});

test("a tentative plan alone cannot wake the coordinator", t => {
  const { db, parent, child, reserve } = fixture(t);
  child(parent, "maybe", { planned: true });
  settle(db, parent);
  assert.equal(db.job(parent.id).state, "interrupted");
  assert.match(db.job(parent.id).outcome!, /tentative/);
  assert.equal(reserve(), undefined);
});

test("only prepared work starts, in priority order, with default checkout exclusion", t => {
  const { db, parent, child, reserve } = fixture(t, 3);
  const planned = child(parent, "tentative", { planned: true, priority: 4 });
  const low = child(parent, "later");
  const high = child(parent, "first", { priority: 2 });
  const other = child(parent, "review", { parallel: true });
  assert.equal(reserve()?.id, high.thread);
  assert.equal(reserve()?.id, other.thread);
  assert.equal(reserve(), undefined);
  assert.equal(db.job(low.id).attempt, 0);
  assert.throws(() => start(db, other, planned.id, "stolen"));
  start(db, parent, planned.id, "new scope");
  wait(db, high, "user");
  assert.equal(reserve()?.id, planned.thread);
  assert.equal(db.job(planned.id).brief, "new scope");
  assert.equal(reserve(), undefined);
  busy(db, high); // An answer from a human always wins over the scheduler.
  assert.equal(db.job(high.id).slot, 1);
});

test("pausing a starting child yields its reservation until there is room again", t => {
  const { db, parent, child, reserve, attach } = fixture(t);
  const first = child(parent);
  const launch = reserve()!;
  control(db, db.job(first.id), "pause", false);
  assert.equal(db.job(first.id).slot, 0);
  const second = child(parent, "also");
  assert.equal(reserve()?.id, second.thread);
  const live = attach(launch);
  control(db, live, "resume", false);
  assert.equal(nextBatch(db, db.job(first.id), 0), undefined);
  wait(db, second, "user");
  assert.ok(nextBatch(db, db.job(first.id), 0));
  assert.equal(db.job(first.id).slot, 1);
});

test("per-tree and global limits are independent of window count; a pause doesn't discard a report", t => {
  const { db, parent, coordinator, run, child, done, reserve, receive } = fixture(t);
  const second = coordinator();
  const live = run();
  child(parent, "also", { parallel: true });
  child(second, "independent", { parallel: true });
  assert.equal(reserve(parent), undefined);
  assert.equal(reserve(second, 1), undefined);
  assert.ok(reserve(second, 2));
  control(db, parent, "pause", false);
  assert.equal(held(db, live), false);
  done(live);
  assert.equal(nextBatch(db, db.job(parent.id), 0), undefined);
  assert.equal(reserve(parent), undefined);
  control(db, db.job(parent.id), "resume", false);
  assert.match(String(receive(parent).content), /done/);
  assert.ok(reserve(parent));
});

test("control scope follows assignment ancestry, not conversation origin", t => {
  const { db, parent, run, child } = fixture(t);
  const live = run(parent, "lead", { constraints: "read only" });
  const leaf = child(live);
  control(db, parent, "pause", true);
  assert.equal(held(db, leaf), true);
  control(db, db.job(parent.id), "resume", true);
  assert.equal(held(db, leaf), false);
  interrupt(db, live, "local Escape");
  assert.equal(db.job(leaf.id).state, "queued");
  assert.equal(db.job(parent.id).state, "waiting");
  control(db, db.job(live.id), "detach", false);
  assert.equal(db.children(parent.id).length, 0);
  assert.equal(db.thread(live.thread)?.origin, parent.thread);
  assert.match(scope(db, db.job(live.id)), /read only/);
  assert.match(scope(db, db.job(live.id)), /no push/);
  control(db, parent, "cancel", true);
  assert.equal(db.job(leaf.id).state, "queued");
  control(db, db.job(live.id), "cancel", true);
  assert.equal(db.job(leaf.id).state, "cancelled");
  assert.ok(db.thread(leaf.thread));
});

test("one-use decisions are local and stale grants cannot be revived by duplicate mail or conversation reuse", t => {
  const { db, parent, run, child } = fixture(t);
  const action = "native test";
  const lead = run();
  const leaf = child(lead);
  const sibling = child(parent, "second");
  permit(db, lead, action, "local only", true);
  assert.match(checkAction(db, sibling, action)!, /one-use/);
  assert.match(checkAction(db, leaf, action)!, /one-use/);
  assert.equal(checkAction(db, lead, action), undefined);
  assert.match(checkAction(db, lead, action)!, /one-use/);
  permit(db, lead, action, "try again", true);
  assert.match(checkAction(db, lead, "different call")!, /expired/);
  assert.match(checkAction(db, lead, action)!, /one-use/);
  permit(db, leaf, action, "test once", true);
  control(db, parent, "scope", true, "No tests");
  assert.equal(db.job(leaf.id).state, "planned");
  assert.match(scope(db, db.job(leaf.id)), /No tests/);
  assert.match(checkAction(db, db.job(leaf.id), action)!, /one-use/);
  for (let i = 0; i < 2; i++) post(db, parent, lead.id, "update", "Allowed once");
  assert.match(checkAction(db, db.job(lead.id), action)!, /one-use/);
  finish(db, db.job(lead.id), "cancelled", "cancelled");
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", lead.thread);
  const reused = child(sibling, "new assignment", { reuse: lead.thread });
  assert.equal(reused.thread, lead.thread);
  assert.equal(reused.parent, sibling.id);
  assert.notEqual(reused.id, lead.id);
  assert.match(checkAction(db, reused, action)!, /one-use/);
});

test("a local override does not widen descendants; a tree correction still reaches a detached branch", t => {
  const { db, parent, run, child } = fixture(t);
  const lead = run();
  wait(db, lead, "children");
  const leaf = run(lead);
  const grandchild = child(leaf);
  control(db, lead, "scope", false, "only local");
  assert.match(scope(db, db.job(lead.id)), /only local/);
  assert.doesNotMatch(scope(db, leaf), /only local/);
  assert.equal(db.job(leaf.id).state, "running");
  control(db, db.job(leaf.id), "detach", false);
  finish(db, db.job(lead.id), "completed", "done");
  permit(db, grandchild, "native-test", "once", true);
  control(db, parent, "scope", true, "No native tests");
  assert.equal(db.job(grandchild.id).state, "planned");
  assert.match(scope(db, grandchild), /No native tests/);
  assert.match(checkAction(db, grandchild, "native-test")!, /one-use/);
});

test("a burst of progress never crowds intervention out of the final report", t => {
  const { db, parent, run, done, receive } = fixture(t);
  const child = run();
  touch(db, child, "Direct intervention");
  for (let n = 0; n < 8; n++) post(db, child, parent.id, "progress", `progress ${n}`);
  assert.equal(nextBatch(db, parent, 0), undefined);
  done(child);
  const { content } = receive(parent);
  assert.match(content, /Direct intervention/);
  assert.match(content, /completed/);
  assert.doesNotMatch(content, /^progress 0$/m);
});

test("pinned children stay open; passive updates do not trigger a turn", t => {
  const { db, run, done, parent } = fixture(t);
  const job = run();
  const runtime = db.runtime(job.thread)!;
  const close = () => canClose(db, job.thread, runtime.token);
  assert.ok(!close());
  touch(db, job, "Direct intervention");
  post(db, job, parent.id, "progress", "50%");
  assert.equal(nextBatch(db, parent, 0), undefined);
  done(job);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  assert.ok(!close());
  control(db, db.job(job.id), "release", false);
  assert.ok(close());
  assert.throws(() => canClose(db, job.thread, "another owner"));
});
