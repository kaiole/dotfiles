import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { conversation, Exchanges, origin, progress, readTranscript, verifyOrigin } from "../side-context.ts";
import type { Member } from "../member.ts";
import { inspect, receiver, scopeMatches } from "../side-delivery.ts";
import { enqueue, message, prepare, saveStatus, type Note } from "../side-save.ts";
import { fixture as tree } from "./fixture.ts";
import { root } from "../work.ts";
import { addSide, claimSide, listSides, openSide, seed, validateSide, withSides, type Side } from "../sides.ts";

function fixture(t: TestContext) {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-side-")));
  t.after(() => rmSync(agent, { force: true, recursive: true }));
  const file = join(agent, "session.jsonl");
  const header = { type: "session" as const, version: 3, id: "original", timestamp: "now", cwd: process.cwd() };
  const branch: SessionEntry[] = [];
  function append(message: object) {
    const id = String(branch.length + 1);
    branch.push({ id, type: "message", parentId: branch.at(-1)?.id ?? null, message, timestamp: "now" } as SessionEntry);
    return id;
  }
  const projection = (entries = branch) => ({ entries: entries.map(sourceEntry => ({ sourceEntry,
    messages: sourceEntry.type === "message" ? [sourceEntry.message] : [] })) }) as SessionProjection;
  const ctx = { cwd: process.cwd(), hasPendingMessages: () => false, ui: { notify() {} }, sessionManager: {
    getSessionId: () => header.id,
    getEntries: () => branch, getBranch: () => branch, getHeader: () => header, getSessionFile: () => file,
    getLeafId: () => branch.at(-1)?.id ?? null, getLeafEntry: () => branch.at(-1),
    getEntry: (id: string) => branch.find(e => e.id === id), buildSessionProjection: projection,
  }, getSystemPromptOptions: () => ({}), isIdle: () => true } as unknown as ExtensionCommandContext;
  const save = () => writeFileSync(file, [header, ...branch].map(e => JSON.stringify(e) + "\n").join(""));
  const user = (content: string) => append({ role: "user", content });
  const assistant = (text: string, stopReason = "stop") => append({ role: "assistant", stopReason,
    content: [{ type: "thinking", thinking: "SECRET" }, { type: "text", text }] });
  save();
  return { agent, file, header, branch, projection, ctx, sm: ctx.sessionManager, save, append, user, assistant };
}

test("only final settled exchanges are stable; unfinished runs get a digest even before the first answer", t => {
  const { ctx, sm, user, assistant, append } = fixture(t);
  const exchanges = new Exchanges();
  const snapshot = () => JSON.parse(exchanges.snapshot(ctx));
  exchanges.start(sm);
  user("First question");
  assistant("Interim stop");
  assert.equal(snapshot().completed, "");
  assert.match(snapshot().progress, /First question/);
  assistant("Final reply");
  append({ role: "bashExecution", output: "SECRET" });
  exchanges.settled(sm, false);
  exchanges.start(sm);
  user("Next question");
  append({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read", arguments: { path: "SECRET" } }] });
  append({ role: "toolResult", details: { threadWorker: "worker" }, content: "SECRET" });
  append({ role: "custom", customType: "thread-mail", content: "SECRET" });
  assistant("Not complete");
  exchanges.settled(sm, true);
  assert.match(snapshot().completed, /Final reply/);
  assert.doesNotMatch(snapshot().completed, /Next question|Not complete/);
  assert.match(snapshot().progress, /Next question.*read/s);
  assert.doesNotMatch(exchanges.snapshot(ctx), /SECRET/);
});

test("tree navigation keeps preexisting stops but does not promote an aborted continuation", t => {
  const { sm, ctx, branch, assistant } = fixture(t);
  const exchanges = new Exchanges();
  assistant("Older answer");
  const whole = sm.getEntries;
  sm.getBranch = () => [];
  exchanges.restore(sm);
  sm.getBranch = whole;
  exchanges.start(sm);
  assistant("Provisional");
  exchanges.settled(sm, true);
  sm.getBranch = () => branch.slice(0, 1);
  assert.match(JSON.parse(exchanges.snapshot(ctx)).completed, /Older answer/);
  sm.getBranch = whole;
  assert.doesNotMatch(JSON.parse(exchanges.snapshot(ctx)).completed, /Provisional/);
});

test("use SDK-projected edits, omissions and summaries; bound excerpts without dropping the rationale or latest question", t => {
  const { assistant, user, append, projection } = fixture(t);
  append({ role: "compactionSummary", summary: "Initial rationale" });
  append({ role: "branchSummary", summary: "Selected branch" });
  user("SECRET");
  assistant("SECRET");
  const stable = new Set<string>();
  for (let i = 0; i < 10; i++) stable.add(assistant("x".repeat(5000)));
  stable.add(assistant("Latest response"));
  append({ role: "compactionSummary", summary: "y".repeat(8000) });
  user("Current task");
  assistant("z".repeat(5000) + "latest progress", "toolUse");
  const p = projection();
  p.entries[2].messages = [{ role: "user", content: "edited", timestamp: 1 }];
  p.entries[3].messages = [];
  const result = conversation(p, stable);
  assert.match(result.completed, /Initial rationale.*Selected branch.*edited.*truncated.*Latest response/s);
  assert.match(result.progress, /Current task.*latest progress/s);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.ok(result.completed.length < 20100 && result.progress.length < 7200);
});

test("saved progress checks the original branch prefix, file identity, and complete parent links", t => {
  const { branch, file, sm, user, projection, save, header } = fixture(t);
  user("question");
  save();
  const parent = origin(sm);
  user("newer");
  save();
  assert.match(progress(parent, projection), /newer/);
  assert.throws(() => verifyOrigin(parent, file, { ...header, id: "other" }, branch), /changed/);
  assert.throws(() => verifyOrigin(parent, file, header, []), /branch changed/);
  branch[0].timestamp = "replaced";
  save();
  assert.throws(() => progress(parent, projection), /branch changed/);
  branch[1].parentId = "invalid";
  save();
  assert.throws(() => readTranscript(file), /lineage/);
});

test("only confirmed durable rows advance the cursor; reject changed drafts, duplicate and stale writers", t => {
  const { agent, sm, branch, user, assistant, append } = fixture(t);
  const pane = { pane: "%1", server: "test", window: "@1", session: "$1" };
  let ticket = "";
  const side = withSides(agent, (db, dir) => {
    const s: Side = { id: "side", created: "now", provider: "mock", modelId: "test", thinking: "high",
      parent: origin(sm), file: join(dir, "side.jsonl") };
    seed(s, 3, "SECRET");
    addSide(db, s);
    openSide(db, s, "", token => { ticket = token; return pane; });
    return s;
  });
  claimSide(agent, ticket, pane);
  branch.push(...validateSide(side));
  let written = branch.length;
  function flush() {
    for (const e of branch.slice(written)) appendFileSync(side.file, JSON.stringify(e) + "\n");
    written = branch.length;
  }
  const review = () => withSides(agent, db => prepare(db, side, branch));
  assert.throws(review, /No new/);
  user("question");
  append({ role: "toolResult", content: "SECRET" });
  assistant("answer");
  flush();
  const cancelled = review();
  assert.deepEqual(cancelled.turns, [{ role: "user", text: "question" }, { role: "assistant", text: "answer" }]);
  assert.deepEqual(review(), cancelled);
  user("changed");
  flush();
  assert.throws(() => withSides(agent, db => enqueue(db, side, branch, cancelled, "old", "stale")), /during review/);
  const draft = review();
  assert.throws(() => withSides(agent, db => {
    enqueue(db, side, branch, draft, "id", "note");
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(review(), draft);
  withSides(agent, db => enqueue(db, side, branch, draft, "id", "note"));
  assert.throws(() => withSides(agent, db => enqueue(db, side, branch, draft, "dup", "note")), /No new/);
  assistant("new");
  flush();
  assert.deepEqual(review().turns, [{ role: "assistant", text: "new" }]);
  withSides(agent, db => {
    assert.match(saveStatus(db, side, true), /1 pending.*note/s);
    db.exec("UPDATE saves SET hold='branch changed'");
    assert.match(saveStatus(db, side), /held: branch changed/);
    db.exec("UPDATE saves SET receipt='abc'; UPDATE sides SET pid=NULL");
    assert.match(saveStatus(db, side), /delivered/);
  });
  assert.throws(review, /ownership/);
});

for (const recorded of [false, true]) {
  test(`a writer handoff rechecks disk and pending saves after acquisition (receipt: ${recorded})`, t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { agent, file, header, sm, save, ctx } = fixture(t);
    const { db, parent } = tree(t);
    header.id = parent.thread;
    save();
    const side: Side = { id: "side", created: "now", provider: "mock", modelId: "test", thinking: "off",
      parent: origin(sm), file: join(agent, "sides/side.jsonl") };
    withSides(agent, index => {
      addSide(index, side);
      index.prepare("INSERT INTO saves(id,side,target,cursor,digest,body) VALUES('n','side',?,'c','hash','reviewed')").run(header.id);
    });
    let acquired = false, appended = false;
    const pi = { on() {}, sendMessage() { appended = true; } } as unknown as ExtensionAPI;
    receiver(pi, agent, () => {
      acquired = true;
      // Prior owner wrote the note while we were still looking at the old file.
      const note = { ...message({ id: "n", side: "side", body: "reviewed" }), type: "custom_message",
        id: "receipt", parentId: null, timestamp: "now" };
      appendFileSync(file, JSON.stringify(note) + "\n");
      if (recorded) withSides(agent, index => index.exec("UPDATE saves SET receipt='receipt'"));
      return { id: header.id, db, token: db.runtime(header.id)!.token, current: () => parent,
        write: (fn: (db: unknown) => unknown) => fn(db) } as unknown as Member;
    })(ctx);
    t.mock.timers.tick(1201);
    assert.ok(acquired);
    assert.equal(appended, false);
    const row = withSides(agent, index => index.prepare("SELECT receipt,hold FROM saves").get()!);
    if (recorded) assert.equal(row.receipt, "receipt");
    else assert.match(String(row.hold), /Transcript changed/);
  });
}

test("receipt recovery verifies persisted note and active branch; never replay to siblings or stale writers", t => {
  const { ctx, sm, user, save, branch, file } = fixture(t);
  user("original");
  save();
  const parent = origin(sm);
  const note: Note = { id: "uuid", side: "s", body: "reviewed", target: parent.id,
    cursor: "cursor", digest: "hash", receipt: null, hold: null };
  user("after capture");
  save();
  assert.equal(inspect(ctx, parent, note), undefined);
  branch.push({ type: "custom_message", ...message(note), id: "receipt", parentId: "2", timestamp: "now" });
  assert.throws(() => inspect(ctx, parent, note), /Transcript changed/);
  save();
  // The parent crossed the progress reader limit between append and receipt.
  const stat = fs.statSync;
  const size = t.mock.method(fs, "statSync", (path: string) => Object.assign(stat(path), { size: 129 * 1024 * 1024 }));
  syncBuiltinESMExports();
  try {
    assert.throws(() => readTranscript(file), /128 MiB/);
    assert.equal(inspect(ctx, parent, note), "receipt");
  } finally { size.mock.restore(); syncBuiltinESMExports(); }
  assert.throws(() => inspect(ctx, parent, { ...note, body: "substituted" }), /Receipt/);
  const sibling = user("alternate");
  branch.at(-1)!.parentId = "1";
  save();
  sm.getBranch = () => branch.filter(e => e.id === "1" || e.id === sibling);
  assert.throws(() => inspect(ctx, parent, note), /Receipt on another branch/);
  assert.throws(() => inspect(ctx, parent, { ...note, id: "second" }, "receipt"), /previous save/);
  assert.throws(() => inspect(ctx, parent, { ...note, id: "second" }), /original continuation/);
  sm.getBranch = () => [];
  assert.throws(() => inspect(ctx, parent, note), /branch changed/);
});

test("a stale window cannot capture an already-written continuation as new", t => {
  const { sm, user, save, branch } = fixture(t);
  user("A");
  user("from another writer");
  save();
  sm.getEntries = sm.getBranch = () => branch.slice(0, 1);
  sm.getLeafId = () => "1";
  assert.throws(() => origin(sm), /Transcript changed/);
});

test("saved progress never redirects to a sibling after capture", t => {
  const { sm, user, branch, save, projection } = fixture(t);
  user("A");
  save();
  const parent = origin(sm);
  user("first continuation");
  save();
  assert.match(progress(parent, projection), /first continuation/);
  user("sibling");
  branch[2].parentId = "1";
  save();
  assert.throws(() => progress(parent, projection), /original continuation/);
  user("back on first");
  branch[3].parentId = "2";
  save();
  const resumed = progress(parent, projection);
  assert.match(resumed, /back on first/);
  assert.doesNotMatch(resumed, /sibling/);
});

test("a side opened at a restored ancestor follows the new continuation, not old descendants", t => {
  const { ctx, sm, branch, user, save, projection } = fixture(t);
  user("A");
  user("B");
  save();
  sm.getBranch = () => branch.slice(0, 1);
  sm.getLeafId = () => "1";
  const parent = origin(sm);
  const note: Note = { id: "uuid", side: "s", body: "reviewed", target: parent.id,
    cursor: "cursor", digest: "hash", receipt: null, hold: null };
  assert.equal(inspect(ctx, parent, note), undefined);
  assert.throws(() => progress(parent, projection), /original continuation/);
  sm.getBranch = () => branch;
  assert.throws(() => inspect(ctx, parent, note), /original continuation/);
  user("C");
  branch[2].parentId = "1";
  save();
  assert.match(progress(parent, projection), /Question: C/);
  sm.getBranch = () => [branch[0], branch[2]];
  assert.equal(inspect(ctx, parent, note), undefined);
  sm.getBranch = () => branch.slice(0, 2);
  assert.throws(() => inspect(ctx, parent, note), /original continuation/);
});

test("standalone can become coordinator; reject reuse, new scope and unbound child", t => {
  const { db, parent, run, done } = tree(t);
  const source = { id: parent.thread, file: "", cwd: "", timestamp: "", anchor: null, digest: "" };
  assert.ok(scopeMatches(db, source));
  const child = run();
  const target = { ...source, id: child.thread };
  assert.ok(!scopeMatches(db, target));
  const bound = { ...target, assignment: { id: child.id, revision: child.revision } };
  assert.ok(scopeMatches(db, bound));
  done(child);
  assert.ok(scopeMatches(db, bound));
  root(db, child.thread, "new task", "interactive", 1);
  assert.ok(!scopeMatches(db, bound));
  db.run("UPDATE assignments SET revision=revision+1 WHERE id=?", parent.id);
  assert.ok(!scopeMatches(db, source));
  assert.ok(!scopeMatches(db, { ...source, assignment: parent }));
});

test("large sides still reopen and save, but the parent reader stays bounded", t => {
  const { agent, sm } = fixture(t);
  const pane = { pane: "%1", server: "test", window: "@1", session: "$1" };
  let ticket = "";
  // Exercise the actual size gates without allocating a 129 MiB test transcript.
  const stat = fs.statSync;
  const mock = t.mock.method(fs, "statSync", (path: string) =>
    Object.assign(stat(path), { size: 129 * 1024 * 1024 }));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const side = withSides(agent, (db, dir) => {
    const s: Side = { id: "side", created: "now", provider: "mock", modelId: "test", thinking: "high",
      parent: origin(sm), file: join(dir, "side.jsonl") };
    seed(s, 3, "background");
    addSide(db, s);
    appendFileSync(s.file, JSON.stringify({ id: "q", type: "message", parentId: "00000003", timestamp: "now",
      message: { role: "user", content: "question" } }) + "\n");
    assert.throws(() => readTranscript(s.parent.file), /128 MiB/);
    openSide(db, s, "", token => { ticket = token; return pane; });
    return s;
  });
  claimSide(agent, ticket, pane);
  const branch = validateSide(side);
  withSides(agent, db => enqueue(db, side, branch, prepare(db, side, branch), "id", "reviewed"));
});

test("private preseed, single pane claim, no startup replay or second writer", t => {
  const { agent, sm } = fixture(t);
  const pane = { pane: "%1", server: "test", window: "@1", session: "$1" };
  let ticket = "";
  const side = withSides(agent, (db, dir) => {
    const s: Side = { id: "side", created: "now", provider: "mock", modelId: "test", thinking: "high",
      parent: origin(sm), file: join(dir, "side.jsonl") };
    seed(s, 3, "background");
    addSide(db, s);
    openSide(db, s, "!literal", token => { ticket = token; return pane; });
    return s;
  });
  assert.equal(statSync(side.file).mode & 0o777, 0o600);
  assert.throws(() => claimSide(agent, ticket, { ...pane, pane: "%2" }), /Unverified/);
  assert.equal(claimSide(agent, ticket, pane).question, "!literal");
  assert.throws(() => claimSide(agent, ticket, pane), /Unverified/);
  withSides(agent, db => {
    assert.equal(listSides(db)[0].id, side.id);
    assert.deepEqual(openSide(db, side, "", () => assert.fail("duplicate launch")), pane);
    db.exec("UPDATE sides SET pid=NULL");
    openSide(db, side, "", token => { ticket = token; return pane; });
  });
  assert.equal(claimSide(agent, ticket, pane).question, null);
  assert.throws(() => validateSide({ ...side, id: "different" }), /mismatched/);
});
