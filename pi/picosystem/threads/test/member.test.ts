import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Member } from "../member.ts";
import { release } from "../runtime.ts";
import { Store } from "../store.ts";
import { actionKey, control, permit, post, start, wait, type Outcome } from "../work.ts";
import { fixture } from "./fixture.ts";

const directive = { text: "directive", source: "interactive input" };
const outcome: Outcome = { summary: "done", changes: "none", verification: "checked", issues: "none" };

function setup(t: TestContext, child = false) {
  let member: Member;
  t.after(() => member?.shutdown());
  const f = fixture(t);
  const { db, dir, path, parent } = f;
  const job = child ? f.run() : parent;
  if (child) {
    wait(db, job, null);
    db.run("UPDATE messages SET handled=1 WHERE recipient=?", job.id);
    db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  }
  release(db, db.runtime(job.thread)!, "offline");
  // Never probe the host tmux server.
  const tmux = process.env.TMUX;
  delete process.env.TMUX;
  t.after(() => { if (tmux !== undefined) process.env.TMUX = tmux; });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const branch: SessionEntry[] = [];
  const ui = { text: "", idle: true, pending: false };
  const sent: unknown[] = [];
  const activity: unknown[] = [];
  const hooks = new Map<string, (...args: unknown[]) => any>();
  const pi = {
    on: (event: string, callback: (...args: unknown[]) => any) => {
      hooks.set(event, callback);
      return () => hooks.delete(event);
    },
    events: { emit: (_name: string, event: unknown) => activity.push(event) },
    getSettings: () => ({}), sendMessage: (message: unknown) => sent.push(message),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui", cwd: dir, isIdle: () => ui.idle, hasPendingMessages: () => ui.pending,
    sessionManager: {
      getSessionFile: () => f.session(job.thread).file, getSessionName: () => "test",
      getSessionId: () => job.thread, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null,
    },
    ui: { setStatus() {}, notify() {}, onTerminalInput: () => () => {}, getEditorText: () => ui.text },
  } as unknown as ExtensionContext;
  member = new Member(pi, ctx, new Store(path), dir);
  const tick = () => t.mock.timers.tick(801);
  function boundary(entries: unknown[] = []) {
    return hooks.get("agent_before_settle")!({
      outcome: "completed", entries,
      context: { contextMessages: [{ role: "assistant", stopReason: "stop" }], pendingMessages: [] },
    }, ctx);
  }
  const projection = (messages: unknown[] = [{ role: "system", sections: {} }]) =>
    hooks.get("context_with_system")!({ messages }, ctx);
  return { ...f, job, member, tick, ui, sent, activity, branch, boundary, projection };
}

test("a rejected first brief rolls back its temporary assignment binding", t => {
  const { member, parent, db, pane, ui } = setup(t);
  control(db, parent, "cancel", false);
  member.pane = pane;
  member.begin();
  ui.pending = true;
  assert.throws(() => member.action(() => {}, directive), /queued input/);
  assert.equal(member.current(), undefined);
  ui.pending = false;
  assert.throws(() => member.action(() => { throw new Error("invalid brief"); }, directive), /invalid brief/);
  assert.equal(member.assigned, false);
  assert.equal(member.current(), undefined);
  const id = member.action((_db, job) => job.id, directive);
  assert.equal(member.current()?.id, id);
  assert.equal(member.assigned, true);
});

test("cancellation fences both an issued turn and a queued one; the slot survives until settlement", t => {
  const { member, job, parent, db, child, reserve, tick, sent } = setup(t, true);
  post(db, parent, job.id, "update", "Please check");
  tick();
  assert.equal(sent.length, 1);
  const queued = db.job(job.id);
  assert.equal(queued.slot, 1);
  control(db, queued, "cancel", false);
  assert.equal(member.current(), undefined);
  member.begin(); // Pi got around to starting after cancellation
  assert.throws(() => member.beforeTool("edit", { path: "stale" }), /No current/);
  assert.throws(() => member.action(() => {}, directive), /No current/);
  child(parent, "next");
  assert.equal(reserve(), undefined);
  assert.equal(db.job(job.id).slot, 1);
  member.settled(true);
  assert.equal(db.job(job.id).slot, 0);
  assert.ok(reserve());
});

test("a changed revision blocks late tools, even after retry, until the old turn drains", t => {
  const { member, db, job, boundary, activity } = setup(t, true);
  member.begin();
  member.stage = outcome;
  control(db, db.job(job.id), "scope", false, "Local only");
  assert.throws(() => control(db, db.job(job.id), "resume", false), /stop first/);
  member.begin();
  assert.throws(() => member.beforeTool("write", {}), /scope changed/);
  boundary();
  assert.deepEqual(activity.at(-1), { quiet: false, fault: true });
  assert.equal(db.job(job.id).slot, 1);
  member.settled(false);
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.job(job.id).slot, 0);
  control(db, db.job(job.id), "resume", false);
  member.begin();
  assert.match(member.beforeTool("subagent", { task: "test" })!, /Local scope/);
});

test("planned and unadmitted reuse can't expose or execute a new brief", t => {
  const { member, db, parent, job, child, done, projection } = setup(t, true);
  done(job);
  const planned = child(parent, "tentative", { reuse: job.thread, planned: true });
  for (const state of ["planned", "queued"]) {
    member.begin();
    assert.equal(projection(), undefined);
    for (const name of ["thread_status", "thread_create", "edit"]) {
      assert.throws(() => member.beforeTool(name, {}), /execution stopped/);
    }
    member.settled(false);
    assert.equal(db.job(planned.id).state, state);
    if (state === "planned") start(db, parent, planned.id, "Prepared");
  }
});

test("headless calls carry narrower scope; even a different tool expires a one-use grant", t => {
  const { member, db, job } = setup(t, true);
  member.begin();
  for (const [name, field] of [["subagent", "task"], ["subagent_continue", "message"]]) {
    assert.match(member.beforeTool(name, { [field]: "edit", background: true })!, /foreground/);
    const input = { [field]: "review only" };
    assert.equal(member.beforeTool(name, input), undefined);
    assert.match(input[field], /no push/);
    assert.match(input[field], /No exceptions or approvals transfer/);
    assert.match(input[field], /review only$/);
  }
  const args = { command: "native-test", timeout: 2 };
  const key = actionKey("bash", { timeout: 2, command: args.command });
  permit(db, job, key, "once", true);
  assert.equal(member.beforeTool("bash", args), undefined);
  assert.match(member.beforeTool("bash", args)!, /one-use/);
  permit(db, job, key, "again", true);
  assert.match(member.beforeTool("thread_status", {})!, /expired/);
  assert.match(member.beforeTool("bash", args)!, /one-use/);
});

test("idle delivery waits for ! completion, dialogs, drafts and prompt preflight", t => {
  const { member, parent, db, tick, ui, sent, branch, boundary } = setup(t);
  post(db, parent, parent.id, "update", "durable");
  member.human("shell");
  tick();
  branch.push({ type: "message", id: "shell", message: { role: "bashExecution" } } as SessionEntry);
  member.dialog = true;
  tick();
  member.dialog = false;
  ui.text = "user draft";
  tick();
  ui.text = "";
  member.human("prompt");
  tick();
  assert.deepEqual(sent, []);
  member.begin();
  boundary();
  member.settled(false);
  tick();
  assert.equal(sent.length, 1);
});

test("delegate cancellation without another model turn releases occupancy, not a staged outcome", t => {
  const { member, db, job, tick, boundary } = setup(t, true);
  member.begin();
  member.workers = true;
  member.stage = outcome;
  boundary();
  member.settled(false);
  assert.equal(db.runtime(job.thread)?.busy, 1);
  member.workers = false;
  tick();
  assert.equal(db.runtime(job.thread)?.busy, 0);
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.job(job.id).slot, 0);
});

test("a failed settlement write gets a conservative idle retry", t => {
  const { member, db, job, tick, boundary } = setup(t, true);
  member.begin();
  member.stage = outcome;
  boundary();
  db.write(() => assert.throws(() => member.settled(false), /locked/));
  assert.equal(db.runtime(job.thread)?.busy, 1);
  tick();
  assert.equal(db.runtime(job.thread)?.busy, 0);
  assert.equal(db.job(job.id).state, "interrupted");
});

test("context refresh preserves prior proposals and unresolved reports but yields to pending input", t => {
  const { member, parent, db, ui, branch, boundary, receive } = setup(t);
  post(db, parent, parent.id, "report", "unresolved finding");
  branch.push(receive(parent));
  member.begin();
  const refresh = { summary: "new", next: "continue" };
  member.handoff = refresh;
  ui.pending = true;
  assert.equal(boundary(), undefined);
  ui.pending = false;
  ui.text = "draft";
  assert.equal(boundary(), undefined);
  ui.text = "";
  member.handoff = refresh;
  const proposal = { type: "custom_message", content: "another extension" };
  const result = boundary([proposal]);
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].firstKeptEntryId, null);
  assert.match(result.entries[0].summary, /unresolved finding/);
  assert.deepEqual(result.entries[1], proposal);
  assert.equal(result.entries[2].customType, "thread-next");
});
