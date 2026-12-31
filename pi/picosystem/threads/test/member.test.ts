import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { nextBatch, observe, projectMail, projectTree } from "../mail.ts";
import { Member } from "../member.ts";
import { BriefSelection, restoredModel, restoreFields } from "../brief-selection.ts";
import { release } from "../runtime.ts";
import { ledgerBusy, retryBusy, Store } from "../store.ts";
import { Workers } from "../workers.ts";
import { actionKey, busy, control, pause, permit, post, start, takeOver, wait, type Outcome } from "../work.ts";
import { fixture } from "./fixture.ts";

const restoring = { model: true, thinking: true };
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
  const ui = { status: undefined as string | undefined, text: "", idle: true, pending: false };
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
    model: { provider: "test", id: "default" }, thinkingLevel: "off",
    mode: "tui", cwd: dir, abort: () => activity.push("abort"), isIdle: () => ui.idle, hasPendingMessages: () => ui.pending,
    sessionManager: {
      getSessionFile: () => f.session(job.thread).file, getSessionName: () => "test", getHeader: () => ({}),
      getSessionId: () => job.thread, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null,
    },
    ui: { setStatus(key: string, value?: string) { if (key === "threads") ui.status = value; }, notify() {}, onTerminalInput: () => () => {}, getEditorText: () => ui.text },
  } as unknown as ExtensionContext;
  member = new Member(pi, ctx, new Store(path), dir);
  const tick = () => t.mock.timers.tick(801);
  function afterTools(entries: unknown[] = [], pendingMessages: unknown[] = [], stopReason = "toolUse") {
    return hooks.get("turn_end")!({
      type: "turn_end", outcome: "completed", entries, toolResults: [{}],
      message: { role: "assistant", stopReason }, context: { pendingMessages },
    }, ctx);
  }
  function boundary(entries: unknown[] = [], stopReason = "stop") {
    member.attemptEnded(stopReason);
    return hooks.get("agent_before_settle")!({
      type: "agent_before_settle", outcome: "completed", entries,
      context: { contextMessages: [{ role: "assistant", stopReason: "stop" }], pendingMessages: [] },
    }, ctx);
  }
  const projection = (messages: unknown[] = [{ role: "system", sections: {} }]) =>
    hooks.get("context_with_system")!({ messages }, ctx);
  return { ...f, job, member, tick, ui, sent, activity, branch, afterTools, boundary, projection, hooks, ctx };
}

test("footer separates child states from unread mail", t => {
  const { ui, tick, run, done, child, parent } = setup(t);
  ui.pending = true;
  tick();
  assert.equal(ui.status, undefined);
  const first = run();
  child(parent, "second");
  tick();
  assert.equal(ui.status, " 1 running · 1 queued");
  done(first);
  tick();
  assert.equal(ui.status, " 1 queued · 1 unread");
});

test("footer separates deeper assignments and descendant workers without relaying their mail", async t => {
  const { ui, tick, db, dir, run, child, activity } = setup(t);
  ui.pending = true;
  const lead = run();
  const sub = child(lead, "sub");
  child(sub, "plan", { planned: true });
  const binding = new Workers(db, lead.thread, db.runtime(lead.thread)!.token, assert.fail).binding(lead);
  const spec = { agent: "readonly", cwd: dir, background: true, writable: false };
  const first = await binding.enqueue({ ...spec, name: "first", sessionId: "a" });
  assert.ok(first.admit());
  const next = await binding.enqueue({ ...spec, name: "next", sessionId: "b" });
  tick();
  assert.equal(ui.status, " 1 running · 2 nested · ↳ 2 workers");
  await first.finish("done", "for lead only");
  tick();
  assert.equal(ui.status, " 1 running · 2 nested · ↳ 1 worker");
  assert.deepEqual(activity, []);
  control(db, lead, "detach", false);
  tick();
  assert.doesNotMatch(ui.status!, /nested|worker/);
  await next.finish("cancelled", "");
});

test("a specialist gets integration guidance once it delegates to a thread", async t => {
  const { job, child, member, projection } = setup(t, true);
  member.begin();
  const instructions = async () => (await projection()).messages[0].sections.threads;
  assert.doesNotMatch(await instructions(), /Own integration decisions/);
  child(job, "analysis");
  assert.match(await instructions(), /Own integration decisions.*acceptance.*decisive evidence/);
});

test("integration guidance persists after a worker-only result", async t => {
  const { member, projection, dir } = setup(t);
  member.begin();
  const lease = await member.binding()!.enqueue({
    name: "reader", agent: "test", cwd: dir, sessionId: "worker", background: true, writable: false,
  });
  assert.ok(lease.admit());
  await lease.finish("done", "evidence");
  const instructions = (await projection()).messages[0].sections.threads;
  assert.match(instructions, /Own integration decisions/);
  assert.doesNotMatch(instructions, /Headless workers still outstanding/);
});

test("busy dispatch obeys checkout exclusion, capacity, holds, input and admission", t => {
  const { member, db, parent, pane, run, done, child, tick, ui, sent } = setup(t);
  member.pane = pane;
  const previous = run();
  done(previous);
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", previous.thread);
  const later = child(parent, "later", { reuse: previous.thread });
  member.begin();
  ui.idle = false;
  const writes = t.mock.method(member.db, "write");
  tick(); // same checkout defaults to serial
  assert.equal(writes.mock.callCount(), 0);
  db.run("UPDATE assignments SET parallel=1 WHERE id=?", later.id);
  for (const column of ["admitted", "paused"] as const) {
    db.run(`UPDATE assignments SET ${column}=1-${column} WHERE id=?`, parent.id);
    tick();
    db.run(`UPDATE assignments SET ${column}=1-${column} WHERE id=?`, parent.id);
  }
  ui.pending = true;
  tick();
  ui.pending = false;
  ui.text = "draft";
  tick();
  ui.text = "";
  member.dialog = true;
  tick();
  member.dialog = false;
  assert.equal(db.job(later.id).attempt, 0);
  member.standaloneWorkers = true;
  tick(); // foreground work and undelivered reports don't prevent dispatch
  assert.equal(db.job(later.id).attempt, 1);
  assert.equal(db.job(later.id).slot, 1);
  const other = child(parent, "other", { parallel: true });
  tick(); // reservation takes the only slot
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(db.job(other.id).attempt, 0);
  assert.deepEqual(sent, []);
});

test("a first brief recovers stale checkout reservations without a running scheduler", async t => {
  const { member, parent, db, dir, coordinator, pane } = setup(t);
  control(db, parent, "cancel", false);
  member.pane = pane;
  member.begin();
  const other = coordinator();
  busy(db, other);
  const pool = new Workers(db, other.thread, db.runtime(other.thread)!.token, assert.fail);
  const writer = await pool.binding(other).enqueue({ name: "writer", agent: "test", cwd: dir, sessionId: "s", background: true, writable: true });
  assert.ok(writer.admit());
  await writer.started(process.pid);
  assert.throws(() => member.action(() => {}, directive), /Checkout busy/);
  db.run("UPDATE runtimes SET birth='expired' WHERE thread=?", other.thread);
  db.run("UPDATE workers SET birth='expired' WHERE assignment=?", other.id);
  member.action(() => {}, directive);
  assert.equal(db.job(other.id).state, "interrupted");
  assert.equal(db.working(other.id), false);
});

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

for (const hook of ["input", "agent_start"]) {
  test(`cancellation during ${hook} registration never unbinds the pending request`, async t => {
    const { db, member, job, projection, activity } = setup(t, true);
    const pending = db.write(() => {
      const turn = member.guard(() => hook === "input" ? member.human("prompt") : member.begin());
      control(db, db.job(job.id), "cancel", false);
      return turn;
    });
    await pending;
    if (hook === "input") member.begin();
    assert.equal(await projection(), undefined);
    assert.equal(activity[0], "abort");
    assert.throws(() => member.beforeTool("edit", {}), /No current/);
    member.settled(true);
    assert.equal(member.assigned, false);
  });
}

test("a failed initial identity read cannot fall through to unassigned tools", async t => {
  const { member, job, db, projection, activity } = setup(t, true);
  const original = member.db.current.bind(member.db);
  t.mock.method(member.db, "current", () => { throw Object.assign(new Error("busy"), { errcode: 5 }); }, { times: 1 });
  const turn = member.guard(() => member.begin());
  control(db, db.job(job.id), "cancel", false);
  await turn;
  assert.equal(original(job.thread), undefined);
  assert.equal(await projection(), undefined);
  assert.equal(activity[0], "abort");
  assert.throws(() => member.beforeTool("edit", {}), /No current/);
});

test("tree navigation fences dispatch and admission before Pi can change the leaf", async t => {
  const { db, parent, child, reserve, attach, hooks, ctx, member } = setup(t);
  const signal = new AbortController().signal;
  const job = child(parent, "at-trust");
  const launch = reserve()!;
  child(parent, "later");
  await db.write(() => hooks.get("session_before_tree")!({ signal, preparation: {} }, ctx));
  assert.equal(db.thread(parent.thread)?.diverged, 1);
  assert.equal(db.job(parent.id).state, "interrupted");
  assert.equal(db.job(job.id).slot, 0);
  attach(launch);
  assert.equal(nextBatch(db, db.job(job.id), 0), undefined);
  assert.equal(reserve(), undefined);
  await hooks.get("session_tree")!({}, ctx);
  assert.equal(db.thread(parent.thread)?.diverged, 1);
  const failure = t.mock.method(member.db, "write", () => { throw new Error("disk unavailable"); });
  assert.deepEqual(await hooks.get("session_before_tree")!({ signal, preparation: {} }, ctx), { cancel: true });
  failure.mock.restore();
});

test("recording a launched pane does not delay stop detection", t => {
  const { db, member, parent, tick, ui, pane, activity } = setup(t);
  member.begin();
  ui.idle = false;
  Object.assign(member, { launching: Promise.resolve(pane) });
  control(db, db.job(parent.id), "interrupt", false);
  tick();
  assert.deepEqual(activity, ["abort"]);
});

test("a changed revision blocks late tools, even after retry, until the old turn drains", async t => {
  const { member, db, job, boundary, activity } = setup(t, true);
  member.begin();
  member.stage = outcome;
  control(db, db.job(job.id), "scope", false, "Local only");
  assert.throws(() => control(db, db.job(job.id), "resume", false), /stop first/);
  member.begin();
  assert.throws(() => member.beforeTool("write", {}), /scope changed/);
  await boundary();
  assert.deepEqual(activity.at(-1), { quiet: false, fault: true });
  assert.equal(db.job(job.id).slot, 1);
  member.settled(false);
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.job(job.id).slot, 0);
  control(db, db.job(job.id), "resume", false);
  member.begin();
  assert.match(member.beforeTool("subagent", { task: "test" })!, /Local scope/);
});

test("failed scope projection aborts instead of allowing an unscoped request", async t => {
  const { member, projection, activity } = setup(t);
  member.begin();
  const lock = t.mock.method(member.db, "lineage", () => { throw new Error("database locked"); });
  assert.equal(await projection(), undefined);
  assert.equal(activity[0], "abort");
  lock.mock.restore();
});

test("a legacy transcript without a leading system message still gets the current scope", async t => {
  const { member, projection } = setup(t);
  member.begin();
  const old = [{ role: "user", content: "old" }, { role: "system", sections: { tools: "tools" } }];
  const { messages } = await projection(old);
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].sections.threads, /no push/);
  assert.deepEqual(messages.slice(1), old);
});

test("planned and unadmitted reuse can't expose or execute a new brief", async t => {
  const { member, db, parent, job, child, done, projection } = setup(t, true);
  done(job);
  const planned = child(parent, "tentative", { reuse: job.thread, planned: true });
  for (const state of ["planned", "queued"]) {
    member.begin();
    assert.equal(await projection(), undefined);
    for (const name of ["thread_status", "thread_create", "edit"]) {
      assert.throws(() => member.beforeTool(name, {}), /execution stopped/);
    }
    member.settled(false);
    assert.equal(db.job(planned.id).state, state);
    if (state === "planned") start(db, parent, planned.id, "Prepared");
  }
});

test("only exact CLI choices override saved values, independently", t => {
  const { ctx } = setup(t);
  assert.deepEqual(restoreFields(ctx, ["--model", "test/default"]), { model: false, thinking: true });
  assert.deepEqual(restoreFields(ctx, ["--thinking", "off"]), { model: true, thinking: false });
  assert.deepEqual(restoreFields(ctx, ["--model", "default:off"]), { model: false, thinking: false });
  assert.deepEqual(restoreFields(ctx, ["--model", "test/default:high", "--thinking", "off"]), { model: false, thinking: false });
  assert.deepEqual(restoreFields(ctx, ["--model", "test/def", "--thinking", "high"]), restoring);
  assert.deepEqual(restoreFields(ctx, ["--", "--model", "test/default"]), restoring);
});

test("restore physical answers but retain a virtual model selection across routed responses", () => {
  const change = { type: "model_change", provider: "test", modelId: "a" } as SessionEntry;
  const answer = { type: "message", message: { role: "assistant", provider: "test", model: "b" } } as SessionEntry;
  let api: string | undefined = "test";
  const ctx = { modelRegistry: { find: () => api && { api } } } as unknown as ExtensionContext;
  assert.equal(restoredModel(ctx, [change, answer]), "test/b");
  assert.equal(restoredModel(ctx, [answer, change]), "test/a");
  api = "pi-virtual";
  assert.equal(restoredModel(ctx, [change, answer]), "test/a");
  api = undefined; // the selected router disappeared but its target remains
  assert.equal(restoredModel(ctx, [change, answer]), "test/a");
});

test("a non-changing explicit level supersedes a stale native thinking entry on reopen", async t => {
  const { member, job, db, parent, done, child, reserve, tick, branch, sent, ctx, projection } = setup(t, true);
  done(job);
  branch.push({ type: "model_change", provider: "test", modelId: "gone" } as SessionEntry);
  branch.push({ type: "thinking_level_change", thinkingLevel: "high" } as SessionEntry);
  const next = child(parent, "accept-clamp", { reuse: job.thread, model: "test/default", thinking: "off" });
  reserve();
  tick();
  await member.prepareBrief(async () => {}); // Pi is already clamped to off; no new native entry
  member.begin();
  branch.push({ ...sent[0] as object, type: "custom_message", id: "first", parentId: null, timestamp: "now" } as SessionEntry);
  await projection();
  assert.equal(db.job(next.id).admitted, 1);
  // A crash before the first response leaves no native record for a
  // physical override that happened to match Pi's startup fallback.
  assert.deepEqual(new BriefSelection(ctx, db, db.job(next.id), restoring).requested, { model: "test/default", thinking: "off" });
  const reuse = { ...db.job(next.id), admitted: 0, model: "test/other", thinking: null };
  assert.deepEqual(new BriefSelection(ctx, db, reuse, restoring).requested, { model: "test/other", thinking: "off" });
  branch.push({ type: "thinking_level_change", thinkingLevel: "low" } as SessionEntry);
  assert.equal(new BriefSelection(ctx, db, reuse, restoring).requested.thinking, "low");
});

test("a rejected switch rolls back, and an aborted fallback is not inherited on replan", async t => {
  const { member, db, job, parent, child, done, reserve, tick, sent, branch, projection, ctx } = setup(t, true);
  done(job);
  const next = child(parent, "new", { reuse: job.thread, model: "test/other", thinking: "low" });
  reserve();
  tick();
  await member.prepareBrief(async ({ model, thinking }) => {
    Object.assign(ctx, { model: { provider: "test", id: model.split("/")[1] }, thinkingLevel: thinking });
  });
  assert.equal(ctx.model!.id, "other");
  member.begin();
  branch.push({ ...sent[0] as object, type: "custom_message", id: "rejected", parentId: null, timestamp: "now" } as SessionEntry);
  control(db, parent, "pause", false);
  assert.equal(await projection(), undefined);
  await member.finish(true);
  assert.equal(ctx.model!.id, "default");
  assert.equal(ctx.thinkingLevel, "off");
  // Pi has saved a failed fallback attempt on an otherwise compatible model.
  branch.push({ type: "message", message: { role: "assistant", provider: "test", model: "fallback", stopReason: "aborted" } } as SessionEntry);
  Object.assign(ctx, { model: { provider: "test", id: "fallback" } });
  control(db, db.job(next.id), "resume", false);
  const replacement = { ...db.job(next.id), model: null, thinking: null };
  for (const reopen of [undefined, restoring]) {
    assert.deepEqual(new BriefSelection(ctx, db, replacement, reopen).requested, { model: "test/default", thinking: "off" });
  }
  branch.push({ type: "thinking_level_change", thinkingLevel: "low" } as SessionEntry);
  Object.assign(ctx, { thinkingLevel: "low" });
  assert.deepEqual(new BriefSelection(ctx, db, replacement, restoring).requested, { model: "test/default", thinking: "low" });
  branch.push({ type: "model_change", provider: "test", modelId: "intentional" } as SessionEntry);
  assert.equal(new BriefSelection(ctx, db, replacement, restoring).requested.model, "test/intentional");
});

test("a failed model switch interrupts before admission rather than using a fallback", async t => {
  const { member, db, job, parent, child, done, reserve, tick, activity, sent, branch, projection } = setup(t, true);
  done(job);
  const next = child(parent, "new", { reuse: job.thread, model: "test/missing", thinking: "high" });
  reserve();
  tick();
  await member.prepareBrief(async request => {
    assert.deepEqual(request, { model: "test/missing", thinking: "high" });
    throw new Error("model unavailable");
  });
  assert.equal(activity[0], "abort");
  // A pre-aborted signal can skip agent_start registration entirely.
  branch.push({ ...sent[0] as object, type: "custom_message", id: "received", parentId: null,
    timestamp: "now" } as SessionEntry);
  assert.equal(await projection(), undefined);
  member.settled(true);
  const failed = db.job(next.id);
  assert.equal(failed.state, "interrupted");
  assert.match(failed.outcome!, /model unavailable/);
  assert.equal(failed.admitted, 0);
  assert.equal(failed.slot, 0);
  assert.equal(failed.paused, 0); // internal abort, not a local stop
  const later = Date.now() + 16000;
  const clock = t.mock.method(Date, "now", () => later);
  const warn = t.mock.method(member, "warn");
  tick();
  assert.equal(warn.mock.callCount(), 0); // no second watchdog settlement
  clock.mock.restore();
  control(db, failed, "cancel", false);
  child(parent, "replacement", { reuse: job.thread });
  reserve();
  tick();
  member.begin();
  branch.push({ ...sent[1] as object, type: "custom_message", id: "replacement", parentId: "received",
    timestamp: "now" } as SessionEntry);
  const messages = branch.map(e => ({ ...e, role: "custom" }));
  const result = await projection(messages);
  assert.doesNotMatch(JSON.stringify(result), /do new/);
  assert.match(JSON.stringify(result), /do replacement/);
  assert.doesNotMatch(JSON.stringify(branch), /do new/); // even a pre-context router sees only IDs
  assert.match(db.job(next.id).brief, /do new/);
});

test("first context requires the queued brief and a still-authorized coordinator", async t => {
  const { member, db, job, parent, child, done, reserve, tick, projection, branch, activity, sent } = setup(t, true);
  done(job);
  const next = child(parent, "next", { reuse: job.thread });
  reserve();
  const update = post(db, parent, next.id, "update", "still relevant");
  tick();
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), new RegExp(update));
  assert.doesNotMatch(JSON.stringify(sent[0]), /do next|still relevant/);
  assert.equal(db.job(next.id).admitted, 0);
  member.begin();
  branch.push({ ...sent[0] as object, type: "custom_message", id: "received", parentId: null,
    timestamp: "now" } as SessionEntry);
  control(db, parent, "pause", false);
  assert.equal(await projection(), undefined);
  assert.equal(activity[0], "abort");
  member.settled(true);
  assert.equal(db.job(next.id).state, "interrupted");
  assert.equal(db.job(next.id).admitted, 0);
  assert.equal(db.job(next.id).slot, 0);
  observe(db, db.job(next.id), branch); // /threads resume in the receiving window
  assert.equal(db.pending(next.id).find(m => m.id === update)!.receipt, null);
  control(db, db.job(next.id), "resume", false);
  assert.equal(db.job(next.id).state, "planned");
  control(db, parent, "resume", false);
  start(db, parent, next.id, "new instructions");
  reserve();
  tick();
  member.begin();
  branch.push({ ...sent[1] as object, type: "custom_message", id: "second", parentId: "received",
    timestamp: "now" } as SessionEntry);
  const messages = branch.filter(e => e.type === "custom_message").map(e => ({ ...e, role: "custom" as const, timestamp: 1 }));
  const result = await projection(messages);
  assert.equal(db.job(next.id).admitted, 1);
  const tree = branch.slice();
  projectTree(db, null, tree);
  for (const view of [result, tree, projectMail(db, job.thread, messages, true), projectMail(db, null, messages)]) {
    assert.doesNotMatch(JSON.stringify(view), /do next/);
    assert.match(JSON.stringify(view), /new instructions/);
    assert.equal(JSON.stringify(view).split("still relevant").length, 2);
  }
  assert.equal(db.pending(next.id).find(m => m.id === update)!.receipt, "second");
  assert.doesNotMatch(JSON.stringify(branch), /do next|new instructions/);
});

test("headless calls carry narrower scope; even a different tool expires a one-use grant", t => {
  const { member, db, job } = setup(t, true);
  member.begin();
  for (const [name, field] of [["subagent", "task"], ["subagent_continue", "message"]]) {
    // A nested foreground result would lose its invocation ID when the
    // outer tool (e.g. codemode) incorporates the answer into its output.
    assert.match(member.beforeTool(name, { [field]: "inspect" }, "outer")!, /directly/);
    const background = { [field]: "edit", background: true };
    assert.equal(member.beforeTool(name, background, "outer"), undefined);
    assert.match(String(background[field]), /no push/);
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

test("an ancestor drain blocks headless starts and a racing refresh but not the running turn", async t => {
  const { member, db, parent, job, boundary } = setup(t, true);
  member.begin();
  member.handoff = { summary: "new", next: "continue" };
  pause(db, parent);
  assert.equal(await boundary(), undefined);
  assert.match(member.beforeTool("subagent", { task: "check" })!, /paused/);
  assert.match(member.beforeTool("subagent_continue", { message: "check" })!, /paused/);
  assert.equal(member.beforeTool("edit", {}), undefined);
  member.stage = outcome;
  await boundary();
  member.settled(false);
  assert.equal(db.job(job.id).state, "completed");
});

test("a user pause fences new headless workers locally and throughout a paused tree", t => {
  const { db, parent, job, member } = setup(t, true);
  member.begin();
  for (const [target, tree] of [[job, false], [parent, true]] as const) {
    control(db, db.job(target.id), "pause", tree);
    for (const name of ["subagent", "subagent_continue"]) assert.match(member.beforeTool(name, {})!, /paused/);
    assert.equal(member.beforeTool("edit", {}), undefined); // admitted work can finish
    control(db, db.job(target.id), "resume", tree);
    assert.equal(member.beforeTool("subagent", { task: "check" }), undefined);
  }
});

test("a deferred terminating refresh leaves the assignment recoverable, not completed", async t => {
  const { member, ui, boundary, activity } = setup(t);
  member.begin();
  member.handoff = { summary: "new", next: "continue" };
  ui.text = "draft";
  assert.equal(await boundary([], "toolUse"), undefined);
  member.settled(false);
  assert.equal(member.current()?.state, "interrupted");
  assert.match(member.current()!.outcome!, /refresh deferred/);
  assert.deepEqual(activity.at(-1), { quiet: false, fault: true });
});

test("a failed or uncommitted refresh boundary never counts as a final stop", async t => {
  const { member, db, boundary } = setup(t);
  member.begin();
  member.handoff = { summary: "new", next: "continue" };
  await db.write(() => boundary([], "toolUse")); // proposal lost despite retry
  member.settled(false);
  assert.equal(member.current()?.state, "interrupted");
});

test("an omitted truncated final attempt cannot publish an earlier staged report", async t => {
  const { member, parent, db, boundary } = setup(t, true);
  member.begin();
  member.stage = outcome;
  await boundary([], "length"); // recovery removed this attempt from projected history
  member.settled(false);
  assert.equal(member.current()?.state, "interrupted");
  assert.match(db.pending(parent.id)[0].content, /Interrupted/);
});

test("a busy coordinator reads reports between tools and drains late batches before its only finish", async t => {
  const { member, parent, db, run, done, ui, afterTools, projection, branch, boundary, tick, sent, activity } = setup(t);
  const child = run();
  member.begin();
  ui.idle = false;
  const instructions = async () => (await projection()).messages[0].sections.threads;
  assert.match(await instructions(), /Do not announce completion/);
  const updates = Array.from({ length: 4 }, (_, n) => post(db, child, parent.id, "update", `update ${n}`));
  done(child);
  const report = db.pending(parent.id).at(-1)!;
  const prior = { type: "custom", customType: "other" };
  const first = await afterTools([prior]);
  assert.equal(first.continue, true);
  assert.deepEqual(first.entries[0], prior);
  assert.deepEqual(first.entries[1].details.ids, updates);
  assert.ok(db.pending(parent.id).every(m => !m.receipt));
  branch.push({ ...first.entries[1], id: "first" });
  assert.match(await instructions(), /Do not announce completion/);
  tick();
  assert.equal(ui.status, " 1 unread");
  const late = await boundary();
  assert.equal(late.continue, true);
  assert.deepEqual(late.entries[0].details.ids, [report.id]);
  assert.deepEqual(activity, []);
  branch.push({ ...late.entries[0], id: "late" });
  member.begin();
  assert.doesNotMatch(await instructions(), /Do not announce completion/);
  assert.match(await instructions(), /Own integration decisions/);
  tick();
  assert.equal(ui.status, undefined);
  assert.equal(db.pending(parent.id).length, 5); // received, but not yet processed
  assert.equal(await afterTools(), undefined);
  assert.equal(db.pending(parent.id).at(-1)?.receipt, "late");
  assert.equal(await boundary(), undefined);
  member.settled(false);
  ui.idle = true;
  tick();
  assert.equal(db.job(parent.id).state, "completed");
  assert.deepEqual(db.pending(parent.id), []);
  assert.deepEqual(activity, [{ quiet: false, fault: false }]);
  assert.deepEqual(sent, []);
});

test("running delivery respects holds, queued input, drafts, workers and idle-only blockers", async t => {
  const { member, parent, db, run, ui, afterTools, boundary, tick, sent } = setup(t);
  const child = run();
  member.begin();
  post(db, child, parent.id, "progress", "passive");
  assert.equal(await afterTools(), undefined);
  post(db, child, parent.id, "update", "new evidence");
  assert.equal(await afterTools([], [], "length"), undefined);
  assert.equal(await afterTools([], [{ role: "user" }]), undefined);
  ui.pending = true;
  assert.equal(await afterTools(), undefined);
  ui.pending = false;
  ui.text = "draft";
  assert.equal(await afterTools(), undefined);
  ui.text = "";
  member.standaloneWorkers = true;
  assert.equal(await afterTools(), undefined);
  member.standaloneWorkers = false;
  for (const hold of [() => control(db, parent, "pause", false), () => pause(db, parent)]) {
    hold();
    assert.equal(await afterTools(), undefined);
    control(db, db.job(parent.id), "resume", false);
  }
  const question = post(db, child, parent.id, "question", "decide");
  wait(db, child, "parent");
  assert.equal(await afterTools(), undefined);
  assert.equal(await boundary(), undefined);
  member.settled(false);
  tick();
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { details: { ids: string[] } }).details.ids[0], question);
});

test("late mail invalidates a staged child report and a dropped proposal cannot complete it", async t => {
  const { member, parent, job, db, boundary, activity } = setup(t, true);
  member.begin();
  member.stage = outcome;
  const id = post(db, parent, job.id, "update", "new evidence");
  const proposal = await boundary();
  assert.match(proposal.entries[0].content, /thread_complete again/);
  assert.equal(member.stage, undefined);
  member.settled(false); // no committed draft or continuation
  assert.deepEqual(activity.at(-1), { quiet: false, fault: true });
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.pending(job.id).find(m => m.id === id)?.receipt, null);
  assert.match(db.pending(parent.id)[0].content, /Interrupted/);
});

test("idle delivery waits for ! completion, dialogs, drafts and prompt preflight", async t => {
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
  ui.text = "new draft";
  assert.equal(await boundary(), undefined);
  member.settled(false);
  tick();
  assert.deepEqual(sent, []);
  ui.text = "";
  tick();
  assert.equal(sent.length, 1);
});

test("an exhausted idle input preflight does not poison a later delivery", async t => {
  const { db, job, parent, member, tick, sent, branch, boundary, projection } = setup(t, true);
  const failure = t.mock.method(member.db, "write", () => { throw Object.assign(new Error("locked"), { errcode: 5 }); });
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now += 16000);
  await assert.rejects(member.input("prompt"), /locked/);
  clock.mock.restore();
  failure.mock.restore();
  assert.equal(member.assigned, false);
  post(db, parent, job.id, "update", "go");
  tick();
  assert.equal(sent.length, 1);
  member.begin();
  branch.push({ ...sent[0] as object, type: "custom_message", id: "sent", parentId: null, timestamp: "now" } as SessionEntry);
  assert.ok(await projection());
  member.stage = outcome;
  await boundary();
  member.settled(false);
  assert.equal(db.job(job.id).state, "completed");
});

test("an abandoned input preflight releases scheduling without unbinding a late prompt", async t => {
  const { member, db, parent, tick, sent, activity, projection } = setup(t);
  const now = Date.now();
  member.human("prompt");
  const clock = t.mock.method(Date, "now", () => now + 16000);
  tick();
  assert.ok(!member.assigned);
  post(db, parent, parent.id, "update", "mail after preflight");
  tick();
  clock.mock.restore();
  assert.equal(sent.length, 1);
  member.begin();
  member.settled(true);
  control(db, db.job(parent.id), "cancel", false);
  member.promptStarting();
  member.begin();
  assert.equal(await projection(), undefined);
  assert.ok(activity.includes("abort"));
  member.settled(true);
});

test("a worker moving into a reserved checkout during automatic preflight cannot strand the slot", async t => {
  const { db, dir, job, parent, member, tick, sent, ctx } = setup(t, true);
  mkdirSync(join(dir, ".git"));
  const cwd = join(dir, "worker");
  mkdirSync(cwd);
  mkdirSync(join(cwd, ".git"));
  busy(db, parent);
  const pool = new Workers(db, parent.thread, db.runtime(parent.thread)!.token, assert.fail);
  const writer = await pool.binding(parent).enqueue({
    name: "worker", agent: "test", cwd, sessionId: "worker", background: true, writable: true,
  });
  assert.ok(writer.admit());
  wait(db, parent, "children");
  const update = post(db, parent, job.id, "update", "wakeup");
  tick();
  assert.equal(sent.length, 1);
  assert.equal(db.runtime(job.thread)!.busy, 1);
  rmSync(join(cwd, ".git"), { recursive: true });
  assert.throws(() => member.begin(), /Checkout busy/);
  member.abort(ctx);
  await member.finish(true);
  assert.equal(db.runtime(job.thread)!.busy, 0);
  assert.equal(db.job(job.id).slot, 0);
  const interrupted = db.job(job.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.paused, 0);
  assert.equal(db.pending(job.id).find(m => m.id === update)!.receipt, null);
  control(db, interrupted, "resume", false);
  tick();
  assert.equal(sent.length, 1);
  await writer.finish("done", "done");
  tick();
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[1]), /wakeup/);
});

test("losing a checkout during a user dialog cannot authorize the next edit", async t => {
  const { db, dir, job, parent, member, projection } = setup(t, true);
  mkdirSync(join(dir, ".git"));
  const cwd = join(dir, "nested");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  busy(db, parent);
  const pool = new Workers(db, parent.thread, db.runtime(parent.thread)!.token, assert.fail);
  const writer = await pool.binding(parent).enqueue({
    name: "writer", agent: "test", cwd, sessionId: "worker", background: true, writable: true,
  });
  assert.ok(writer.admit());
  wait(db, parent, "children");
  member.begin();
  await member.decide((ledger, live) => wait(ledger, live, "user"));
  rmSync(join(cwd, ".git"), { recursive: true });
  await assert.rejects(member.answer(() => assert.fail()), /Checkout busy/);
  assert.throws(() => member.beforeTool("edit", {}), /execution stopped/);
  assert.equal(await projection(), undefined);
  await member.finish(true);
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.runtime(job.thread)!.busy, 0);
  await writer.finish("done", "done");
});

test("startup fallback cannot persist an implicit virtual switch before prompt admission", async t => {
  const { member, ctx, branch, sent, tick, db, parent, job } = setup(t, true);
  branch.push({ type: "model_change", provider: "test", modelId: "no-auth" } as SessionEntry);
  Object.assign(ctx, { model: { provider: "test", id: "router", api: "pi-virtual" } });
  Object.assign(ctx.sessionManager, { buildSessionProjection: () => ({ messages: [] }) });
  // Pi records its virtual fallback after input and before agent_start,
  // even when a checkout check would subsequently reject the prompt.
  await assert.rejects(member.input("prompt"), /test\/no-auth/);
  assert.equal(member.assigned, false);
  post(db, parent, job.id, "update", "still waiting");
  tick();
  assert.equal(sent.length, 0);
  assert.match(db.job(job.id).outcome!, /test\/no-auth/);
});

test("a rejected prompt and a thinking-only switch cannot authorize a missing model", async t => {
  const { db, dir, job, member, coordinator, branch, tick, hooks, sent, ctx, parent } = setup(t, true);
  branch.push({ type: "model_change", provider: "test", modelId: "missing" } as SessionEntry);
  const other = coordinator();
  busy(db, other);
  const pool = new Workers(db, other.thread, db.runtime(other.thread)!.token, assert.fail);
  const writer = await pool.binding(other).enqueue({ name: "worker", agent: "test", cwd: dir, sessionId: "worker",
    background: true, writable: true });
  assert.ok(writer.admit());
  member.human("prompt");
  assert.throws(() => member.begin(), /Checkout busy/);
  member.abort(ctx);
  // Pi persisted the failed request on its fallback even though the
  // requested model is still registered (credentials unavailable).
  Object.assign(ctx, { modelRegistry: { find: () => ({ api: "physical" }) } });
  branch.push({ type: "message", message: { role: "assistant", provider: "test", model: "default", stopReason: "aborted" } } as SessionEntry);
  await member.finish(true);
  hooks.get("thinking_level_select")!({ level: "low" });
  Object.assign(ctx, { thinkingLevel: "low" });
  await writer.finish("done", "writer");
  wait(db, other, null);
  post(db, parent, job.id, "update", "hello");
  tick();
  assert.equal(sent.length, 0);
  assert.match(db.job(job.id).outcome!, /test\/missing/);
});

test("a thrown checkout check redacts the rejected prompt before Pi persists it", async t => {
  const { member, hooks, ctx } = setup(t);
  member.human("prompt");
  t.mock.method(member.db, "thread", () => { throw new Error("Checkout changed"); }, { times: 1 });
  assert.throws(() => member.begin(), /Checkout changed/);
  member.abort(ctx);
  const message = { role: "user", content: "DO_NOT_RUN" };
  const replacement = hooks.get("message_end")!({ message });
  assert.doesNotMatch(JSON.stringify(replacement?.message ?? message), /DO_NOT_RUN/);
  await member.finish(true);
});

test("a checkout conflict rejects a human turn without interrupting existing work", async t => {
  const { db, dir, job, member, coordinator, boundary, tick, hooks } = setup(t);
  const spec = { name: "reader", agent: "test", cwd: dir, sessionId: "worker", background: true, writable: false };
  member.begin();
  const reader = await member.binding()!.enqueue(spec);
  assert.ok(reader.admit());
  await boundary();
  member.settled(false);
  const other = coordinator();
  busy(db, other);
  const pool = new Workers(db, other.thread, db.runtime(other.thread)!.token, assert.fail);
  const writer = await pool.binding(other).enqueue({ ...spec, writable: true });
  assert.ok(writer.admit());
  member.human("prompt");
  assert.throws(() => member.begin(), /Checkout busy/);
  const message = { role: "user", content: "REJECTED_INPUT" };
  const replace = hooks.get("message_end")!;
  assert.doesNotMatch(JSON.stringify(replace({ message }).message), /REJECTED_INPUT/);
  member.settled(true);
  assert.equal(replace({ message }), undefined);
  tick();
  assert.equal(db.job(job.id).state, "waiting");
  assert.equal(db.job(job.id).revision, job.revision);
  assert.equal(reader.signal.aborted, false);
  await writer.finish("done", "writer");
  await reader.finish("done", "reader");
  member.begin();
  assert.ok(member.assigned);
});

test("delegate cancellation without another model turn releases occupancy, not a staged outcome", async t => {
  const { member, db, job, tick, boundary } = setup(t, true);
  member.begin();
  member.standaloneWorkers = true;
  member.stage = outcome;
  await boundary();
  member.settled(false);
  assert.equal(db.runtime(job.thread)?.busy, 1);
  member.standaloneWorkers = false;
  tick();
  assert.equal(db.runtime(job.thread)?.busy, 0);
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.job(job.id).slot, 0);
});

test("shutdown retries a busy ledger without losing the writer release", async t => {
  const { db, job, member } = setup(t);
  const closing = db.write(() => member.shutdown());
  assert.ok(db.runtime(job.thread));
  await closing;
  assert.equal(db.runtime(job.thread), undefined);
});

test("a trust timeout during another turn is announced when idle and not on every tick", async t => {
  const { db, member, parent, child, reserve, tick, activity, boundary, ui } = setup(t);
  const job = child(parent);
  reserve();
  db.run("UPDATE runtimes SET stalled=1 WHERE thread=?", job.thread);
  member.begin();
  ui.idle = false;
  tick();
  assert.deepEqual(activity, []);
  await boundary();
  member.settled(false);
  ui.idle = true;
  tick();
  tick();
  assert.deepEqual(activity, [{ quiet: true, fault: false }, { alert: "attention" }]);
});

test("interrupted siblings get one reminder, then explicit takeover resolves the tree", async t => {
  const { db, parent, run, member, tick, ui, activity, receive, boundary, branch, projection } = setup(t);
  const lost = [];
  for (const key of ["follow-up A", "follow-up B"]) {
    const child = run(parent, key);
    lost.push(child.id);
    release(db, db.runtime(child.thread)!, "database unavailable");
  }
  branch.push(receive(parent));
  member.begin();
  tick();
  assert.equal(ui.status, " 2 interrupted");
  const reminder = await boundary();
  assert.equal(reminder.continue, true);
  const entry = reminder.entries[0];
  assert.equal(entry.customType, "thread-unresolved");
  for (const id of lost) assert.ok(entry.content.includes(id));
  branch.push({ ...entry, id: "reminder" });
  member.begin();
  assert.match((await projection()).messages[0].sections.threads, /thread_takeover/);
  assert.equal(await boundary(), undefined);
  member.settled(false);
  tick();
  assert.equal(db.job(parent.id).wait, "children");
  assert.deepEqual(activity, [{ quiet: true, fault: false }, { alert: "error" }]);
  member.begin();
  for (const id of lost) {
    member.action((db, live) => takeOver(db, live, id, "Inspected and verified the checkout"));
    assert.equal(db.job(id).state, "cancelled");
  }
  assert.equal(await boundary(), undefined);
  member.settled(false);
  tick();
  assert.equal(ui.status, undefined);
  assert.equal(db.job(parent.id).state, "completed");
  assert.deepEqual(activity.at(-1), { quiet: false, fault: false });
});

test("an unresolved child alert survives a quiet turn for a sibling report", async t => {
  const { db, parent, run, done, member, tick, activity, receive, boundary, branch } = setup(t);
  const lost = run();
  release(db, db.runtime(lost.thread)!, "offline");
  const settleReport = async () => {
    branch.push(receive(parent, 0, branch));
    member.begin();
    const reminder = await boundary();
    if (reminder) {
      assert.equal(reminder.continue, true);
      branch.push({ ...reminder.entries[0], id: "reminder" });
      member.begin();
      assert.equal(await boundary(), undefined);
    }
    member.settled(false);
    tick();
    tick();
  };
  const expected = [{ quiet: true, fault: false }, { alert: "error" }];
  await settleReport();
  assert.deepEqual(activity, expected);
  done(run(parent, "sibling"));
  await settleReport();
  assert.deepEqual(activity, [...expected, ...expected]);
});

test("an offline child waiting for its parent needs manual reopening to consume a reply", t => {
  const { db, parent, run, tick, activity } = setup(t);
  const job = run();
  wait(db, job, "parent");
  db.run("UPDATE runtimes SET busy=0 WHERE thread=?", job.thread);
  const question = post(db, job, parent.id, "question", "Which?");
  db.run("UPDATE messages SET handled=1 WHERE id=?", question);
  release(db, db.runtime(job.thread)!, "offline");
  post(db, parent, job.id, "reply", "first", question);
  tick();
  assert.equal(db.job(job.id).state, "waiting");
  assert.deepEqual(activity, [{ alert: "attention" }]);
});

test("ledger retries preserve a single-use grant and never reapply a worker prompt", async t => {
  const { member, db, job } = setup(t, true);
  member.begin();
  const args = { task: "inspect" };
  const key = actionKey("subagent", args);
  permit(db, job, key, "one", true);
  const attempt = () => member.guard(() => member.beforeTool("subagent", args));
  const retry = db.write(attempt);
  assert.deepEqual(args, { task: "inspect" });
  assert.equal(await retry, undefined);
  assert.equal(args.task.split("Headless worker:").length, 2);
  assert.match(member.beforeTool("subagent", { task: "inspect" })!, /one-use/);
  assert.ok(ledgerBusy({ errcode: 517 }));
  const signal = new AbortController();
  const cancelled = db.write(() => retryBusy(() => member.write(() => assert.fail()), signal.signal));
  signal.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
});

test("a contested final boundary and settlement publish once, not a spurious local stop", async t => {
  const { member, db, job, parent, boundary, tick, activity } = setup(t, true);
  member.begin();
  member.stage = outcome;
  await db.write(() => boundary());
  const pending = db.write(() => member.finish(false));
  tick();
  assert.equal(db.job(job.id).slot, 1);
  assert.equal(db.pending(parent.id).length, 0);
  await pending;
  assert.equal(db.job(job.id).state, "completed");
  assert.equal(db.job(job.id).slot, 0);
  assert.deepEqual(db.pending(parent.id).map(m => m.content), ["completed: " + JSON.stringify(outcome)]);
  assert.deepEqual(activity, [{ quiet: true, fault: false }]);
});

test("retry of settlement rechecks a changed scope and preserves the original interruption", async t => {
  const { member, db, job, parent, boundary } = setup(t, true);
  member.begin();
  member.stage = outcome;
  await boundary();
  const pending = db.write(() => member.finish(false));
  control(db, db.job(job.id), "scope", false, "narrower");
  await pending;
  assert.equal(db.job(job.id).state, "interrupted");
  assert.equal(db.job(job.id).outcome, "Scope or approval changed");
  assert.deepEqual(db.pending(parent.id).map(m => m.kind), ["intervention", "report"]);
});

test("a local abort before admission or across a failed settlement cannot be taken over", async t => {
  const { member, db, job, parent, child, reserve, receive, tick } = setup(t, true);
  member.begin();
  const failure = t.mock.method(member.db, "write", () => { throw new Error("disk I/O failure"); });
  await member.finish(true);
  failure.mock.restore();
  tick();
  assert.match(db.job(job.id).outcome!, /disk I\/O failure/);
  receive(parent);
  assert.throws(() => takeOver(db, parent, job.id, "checked"), /Human stop/);

  control(db, db.job(job.id), "cancel", false);
  wait(db, parent, "children");
  const fresh = child(parent, "new", { reuse: job.thread });
  reserve();
  tick();
  member.begin();
  member.settled(true);
  assert.equal(db.job(fresh.id).admitted, 0);
  assert.equal(db.job(fresh.id).state, "interrupted");
  receive(parent);
  assert.throws(() => takeOver(db, parent, fresh.id, "checked"), /Human stop/);
});

test("an exhausted settlement retry reports the cause and never replays the outcome", async t => {
  const { member, db, job, parent, tick, boundary } = setup(t, true);
  member.begin();
  member.stage = outcome;
  await boundary();
  const failure = t.mock.method(member.db, "write", () => { throw new Error("disk I/O failure"); });
  await member.finish(false);
  failure.mock.restore();
  assert.equal(db.runtime(job.thread)?.busy, 1);
  tick();
  assert.match(db.job(job.id).outcome!, /disk I\/O failure/);
  assert.doesNotMatch(db.pending(parent.id)[0].content, /Stopped locally|completed/);
});

test("a failed settlement releases occupancy despite drafts or abandoned input", async t => {
  const { member, db, job, tick, boundary, ui } = setup(t, true);
  member.begin();
  member.stage = outcome;
  await boundary();
  db.write(() => assert.throws(() => member.settled(false), /locked/));
  assert.equal(db.runtime(job.thread)?.busy, 1);
  await assert.rejects(member.input("prompt"), /Previous settlement pending/);
  ui.text = "unfinished draft";
  tick();
  assert.equal(db.runtime(job.thread)?.busy, 0);
  assert.equal(db.job(job.id).state, "interrupted");
});

test("a transient read failure building a handoff does not discard the request", async t => {
  const { member, boundary } = setup(t);
  member.begin();
  member.handoff = { summary: "keep", next: "continue" };
  const pending = member.db.pending.bind(member.db);
  let attempts = 0;
  t.mock.method(member.db, "pending", (id: string) => {
    if (++attempts === 2) throw Object.assign(new Error("busy reading unresolved inbox"), { errcode: 5 });
    return pending(id);
  });
  const result = await boundary();
  assert.ok(attempts > 2);
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].summary, "keep");
  assert.equal(member.handoff, undefined);
});

test("Pi summaries cannot bring discarded answers back into context or change the audit trail", async t => {
  const { member, dir, hooks, ctx, afterTools } = setup(t);
  member.begin();
  const binding = member.binding()!;
  const spec = { name: "review", agent: "test", cwd: dir, sessionId: "worker", writable: false };
  const worker = await binding.enqueue({ ...spec, background: true });
  const sibling = await binding.enqueue({ ...spec, background: false });
  assert.ok(worker.admit() && sibling.admit());
  await worker.finish("done", "retired mail");
  await sibling.finish("done", "retired foreground");
  const batch = (await afterTools()).entries[0];
  const foreground = { role: "toolResult", details: { threadWorker: sibling.id }, content: "retired foreground" };
  const signal = new AbortController().signal;
  const prepare = () => ({ messagesToSummarize: [{ ...batch, role: "custom" }], turnPrefixMessages: [foreground] });
  const compact = hooks.get("session_before_compact")!;
  // An answer still awaiting settlement can be revoked during summarization.
  assert.deepEqual(await compact({ signal, preparation: prepare() }, ctx), { cancel: true });
  const tree = { userWantsSummary: true, entriesToSummarize: [batch, { type: "message", message: foreground }] };
  await hooks.get("session_before_tree")!({ signal, preparation: tree }, ctx);
  assert.match(tree.entriesToSummarize[0].content, /discarded/);
  assert.doesNotMatch(JSON.stringify(tree), /retired/);
  const preparation = prepare();
  assert.equal(await compact({ signal, preparation }, ctx), undefined);
  assert.doesNotMatch(JSON.stringify(preparation), /retired/);
  assert.match(batch.content, /retired mail/);
  assert.equal(foreground.content, "retired foreground");

  // Pi routes summaries using the entire raw context, not just the cut.
  Object.assign(ctx, { model: { api: "pi-virtual" } });
  Object.assign(ctx.sessionManager, { buildSessionProjection: () => ({ messages: [foreground] }) });
  const empty = { messagesToSummarize: [], turnPrefixMessages: [] };
  assert.deepEqual(await compact({ signal, preparation: empty }, ctx), { cancel: true });
  assert.deepEqual(await hooks.get("session_before_tree")!({ signal,
    preparation: { userWantsSummary: true, entriesToSummarize: [] } }, ctx), { cancel: true });
});

test("a handoff keeps worker answers identifiable if a scope correction wins before the next turn", async t => {
  const { member, job, dir, db, boundary, branch, afterTools, projection, hooks } = setup(t);
  // A reloaded Member has not observed the request retained by Pi.
  assert.deepEqual(hooks.get("cache_warming_decision")!({}), { action: "stop" });
  member.begin();
  const lease = await member.binding()!.enqueue({
    name: "reader", agent: "test", cwd: dir, sessionId: "worker", background: true, writable: false,
  });
  assert.ok(lease.admit());
  await lease.finish("done", "answer before correction");
  const batch = (await afterTools()).entries[0];
  branch.push({ ...batch, id: "receipt" });
  member.handoff = { summary: "summary: answer before correction", next: "continue with answer before correction" };
  const { entries } = await boundary();
  assert.doesNotMatch(entries[0].summary, /answer before correction/);
  assert.deepEqual(entries[1].details, batch.details);
  const messages = [{ role: "system", sections: {} }, { role: "compactionSummary", summary: entries[0].summary },
    ...entries.slice(1).map((e: object) => ({ ...e, role: "custom" }))];
  assert.match(JSON.stringify(await projection(messages)), /continue with answer before correction/);
  const warm = hooks.get("cache_warming_decision")!;
  assert.equal(warm({}), undefined);
  control(db, db.job(job.id), "scope", true, "new directive");
  assert.deepEqual(warm({}), { action: "stop" });
  member.settled(true);
  control(db, db.job(job.id), "resume", false);
  member.begin();
  const projected = JSON.stringify(await projection(messages));
  assert.doesNotMatch(projected, /answer before correction/);
  assert.match(projected, /discarded/);
});

test("context refresh preserves prior proposals and unresolved reports but yields to pending input", async t => {
  const { member, parent, db, ui, branch, boundary, receive } = setup(t);
  post(db, parent, parent.id, "report", "unresolved finding");
  branch.push(receive(parent));
  member.begin();
  const refresh = { summary: "new", next: "continue" };
  member.handoff = refresh;
  ui.pending = true;
  assert.equal(await boundary(), undefined);
  ui.pending = false;
  ui.text = "draft";
  assert.equal(await boundary(), undefined);
  ui.text = "";
  member.handoff = refresh;
  const proposal = { type: "custom_message", content: "another extension" };
  const result = await boundary([proposal]);
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].firstKeptEntryId, null);
  assert.match(result.entries[0].summary, /unresolved finding/);
  assert.deepEqual(result.entries[1], proposal);
  assert.equal(result.entries[2].customType, "thread-next");
});
