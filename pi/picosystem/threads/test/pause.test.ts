import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { nextBatch, settle } from "../mail.ts";
import { Store } from "../store.ts";
import { control, draining, held, interrupt, pause, pauseTicket, post, resumePause, resumeSnapshot, scope, start, wait } from "../work.ts";
import { fixture } from "./fixture.ts";

test("a conversational pause drains admitted work, answers blockers, parks reports and fences new starts", t => {
  const { db, path, parent, child, run, receive, done, reserve } = fixture(t);
  const lead = run();
  const queued = child(parent, "later");
  const planned = child(lead, "plan", { planned: true });
  pause(db, parent);
  pause(db, parent);
  assert.equal(db.pauses(parent.id).length, 1);
  assert.equal(db.job(lead.id).revision, lead.revision);
  assert.equal(db.job(lead.id).slot, 1);
  assert.match(scope(db, lead), /New starts paused/);
  assert.throws(() => child(lead, "new"), /paused/);
  assert.throws(() => start(db, lead, planned.id, "go"), /paused/);
  control(db, planned, "cancel", false);
  const question = post(db, lead, parent.id, "question", "which label?");
  wait(db, lead, "parent");
  settle(db, db.job(lead.id));
  assert.equal(reserve(), undefined);
  assert.match(receive(parent).content, /which label/);
  post(db, parent, lead.id, "reply", "blue", question);
  settle(db, db.job(parent.id));
  assert.equal(db.job(parent.id).slot, 0);
  assert.match(receive(lead).content, /blue/);
  done(lead);
  assert.equal(nextBatch(db, db.job(parent.id), 0), undefined);
  assert.equal(db.job(queued.id).attempt, 0);
  const reopened = new Store(path);
  try {
    assert.equal(draining(reopened, parent), true);
    assert.equal(resumePause(reopened, parent, pauseTicket(reopened, parent)), false);
  } finally { reopened.close(); }
  assert.match(receive(parent).content, /done/);
  settle(db, db.job(parent.id));
  assert.equal(reserve()?.id, queued.thread);
});

test("a reserved pane and nested queue cannot start across a pause", t => {
  const { db, parent, child, run, reserve, attach } = fixture(t);
  const lead = run();
  const leaf = child(lead, "waiting at trust");
  const later = child(lead, "later");
  settle(db, lead);
  const spec = reserve(lead)!;
  assert.equal(db.job(leaf.id).slot, 1);
  pause(db, parent);
  assert.equal(db.job(leaf.id).slot, 0);
  const live = attach(spec);
  assert.equal(nextBatch(db, live, 0), undefined);
  assert.equal(reserve(lead), undefined);
  assert.equal(db.job(later.id).attempt, 0);
  resumePause(db, parent, pauseTicket(db, parent));
  assert.ok(nextBatch(db, live, 0));
});

test("a model cannot lift another hold, reach a non-child or recover an interruption", t => {
  const { db, parent, run, child, coordinator } = fixture(t);
  const lead = run();
  const leaf = child(lead);
  const unrelated = coordinator();
  for (const other of [leaf, unrelated]) {
    assert.throws(() => pause(db, parent, other.id), /direct active child/);
    assert.throws(() => pauseTicket(db, parent, other.id), /direct active child/);
  }
  control(db, lead, "pause", true);
  assert.throws(() => pauseTicket(db, parent, lead.id), /No pause/);
  pause(db, parent, lead.id);
  assert.throws(() => pauseTicket(db, lead), /No pause/);
  pause(db, lead);
  const first = pauseTicket(db, parent, lead.id);
  assert.equal(resumePause(db, parent, first), true);
  assert.equal(draining(db, lead), true);
  assert.equal(resumePause(db, lead, pauseTicket(db, lead)), true);
  assert.equal(held(db, leaf), true);
  pause(db, parent, lead.id);
  assert.throws(() => resumePause(db, parent, first), /changed/);
  const second = pauseTicket(db, parent, lead.id);
  interrupt(db, lead, "local Escape");
  assert.throws(() => resumePause(db, parent, second), /changed/);
  assert.equal(resumePause(db, parent, pauseTicket(db, parent, lead.id)), true);
  assert.equal(db.job(lead.id).state, "interrupted");
  assert.equal(db.job(lead.id).subtree, 1);
});

test("empty and planned-only paused roots park intentionally, not interrupted or completed", t => {
  const { db, parent, child, receive, coordinator } = fixture(t);
  const planned = coordinator();
  child(planned, "tentative", { planned: true });
  for (const job of [parent, planned]) {
    pause(db, job);
    settle(db, db.job(job.id));
    assert.equal(db.job(job.id).state, "waiting");
    assert.equal(db.job(job.id).slot, 0);
    control(db, db.job(job.id), "resume", false);
    assert.equal(draining(db, job), false);
    assert.match(receive(job).content, /lifted the pause/);
    settle(db, db.job(job.id)); // Release this checkout before the other coordinator wakes.
  }
});

test("lifting an ancestor hold wakes nested coordinators parked with only tentative work", t => {
  const { db, parent, run, child, receive } = fixture(t);
  const lead = run();
  const plan = child(lead, "not ready", { planned: true });
  pause(db, parent);
  settle(db, lead);
  assert.equal(db.job(lead.id).wait, "paused");
  assert.equal(nextBatch(db, db.job(lead.id), 0), undefined);
  resumePause(db, parent, pauseTicket(db, parent));
  assert.match(receive(lead).content, /lifted the pause/);
  assert.equal(db.job(plan.id).state, "planned");
});

test("human tree resume confirmations expire on new holds, local pauses and descendant stops", t => {
  const { db, parent, run } = fixture(t);
  const leaf = run();
  const ticket = () => resumeSnapshot(db, db.job(parent.id), true);
  const initial = ticket();
  control(db, parent, "pause", false);
  assert.notEqual(ticket(), initial);
  pause(db, parent, leaf.id);
  const first = ticket();
  resumePause(db, parent, pauseTicket(db, parent, leaf.id));
  pause(db, parent, leaf.id);
  assert.notEqual(ticket(), first);
  resumePause(db, parent, pauseTicket(db, parent, leaf.id));
  control(db, leaf, "pause", true);
  const paused = ticket();
  control(db, db.job(leaf.id), "resume", true);
  control(db, db.job(leaf.id), "pause", true);
  assert.notEqual(ticket(), paused);
  const second = ticket();
  interrupt(db, leaf, "Esc");
  assert.notEqual(ticket(), second);
});

test("version two cannot turn an interrupted reservation resumed as waiting into admitted work", t => {
  const { db, path, parent, child, reserve, attach } = fixture(t);
  const job = child(parent);
  attach(reserve()!);
  // Older ledgers allowed recovery without ever receiving the first brief.
  wait(db, job, null);
  post(db, job, job.id, "recovery", "obsolete recovery");
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE assignments DROP COLUMN model; ALTER TABLE assignments DROP COLUMN thinking");
  old.exec("DROP TABLE worktrees; DROP TABLE workers; ALTER TABLE assignments DROP COLUMN workerLimit; ALTER TABLE assignments DROP COLUMN admitted; ALTER TABLE assignments DROP COLUMN pauseGeneration; PRAGMA user_version=2");
  old.close();
  const upgraded = new Store(path);
  try {
    const live = upgraded.job(job.id);
    assert.equal(live.state, "interrupted");
    assert.equal(live.admitted, 0);
    control(upgraded, live, "resume", false);
    assert.equal(upgraded.job(job.id).state, "planned");
    assert.deepEqual(upgraded.pending(job.id), []);
  } finally { upgraded.close(); }
});

test("version one upgrades without losing existing human pauses or scope", t => {
  const { db, path, parent } = fixture(t);
  control(db, parent, "pause", true);
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE assignments DROP COLUMN model; ALTER TABLE assignments DROP COLUMN thinking");
  old.exec("DROP TABLE worktrees; DROP TABLE workers; ALTER TABLE assignments DROP COLUMN workerLimit; ALTER TABLE assignments DROP COLUMN admitted; ALTER TABLE assignments DROP COLUMN pauseGeneration; DROP TABLE pauses; PRAGMA user_version=1");
  old.close();
  const reopened = new Store(path);
  try {
    assert.equal(held(reopened, reopened.job(parent.id)), true);
    assert.match(scope(reopened, reopened.job(parent.id)), /no push/);
    assert.deepEqual(reopened.pauses(parent.id), []);
  } finally { reopened.close(); }
});
