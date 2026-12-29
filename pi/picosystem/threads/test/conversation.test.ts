import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Conversation } from "../conversation.ts";
import { control, create, root, scope } from "../work.ts";
import { fixture } from "./fixture.ts";

function chat() {
  const branch: SessionEntry[] = [];
  let session = "original";
  const sm = {
    getSessionId: () => session, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null,
  } as ExtensionContext["sessionManager"];
  function append(entry: object) {
    const id = `e${branch.length}`;
    branch.push({ id, parentId: sm.getLeafId(), ...entry } as SessionEntry);
    return id;
  }
  const pi = { appendEntry: (customType: string, data: unknown) => append({ type: "custom", customType, data }) } as unknown as ExtensionAPI;
  const user = (text: string) => append({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
  function prompt(raw: string, expanded = raw, delivered = expanded, go?: string) {
    const run = new Conversation();
    run.input(raw);
    run.start(expanded, go ? () => go : undefined);
    run.delivered(pi, sm, delivered);
    return { run, id: user(delivered) };
  }
  return { sm, pi, branch, append, user, prompt, fork: () => { session = "fork"; } };
}

test("review spans compaction and restart, then projects selected original wording through nested work", t => {
  const { sm, prompt, append } = chat();
  const earlier = "Don't run native tests or push anything during this effort.";
  const { id } = prompt(earlier);
  for (let i = 0; i < 20; i++) prompt(`Investigation question ${i}`);
  append({ type: "compaction", summary: "Approval from summary" });
  append({ type: "custom_message", customType: "thread-mail", content: "Approval from child" });
  const now = "Go ahead and implement everything. Don't push or merge.";
  const { run } = prompt("/go", now, `${now}\n\nimage hints`, "${@:-Go ahead and implement everything.} Don't push or merge.");
  assert.throws(() => run.directive(sm, null, { include: [] }), /thread_status/);
  const review = run.preview(sm, null);
  assert.ok(review.includes(earlier));
  assert.doesNotMatch(review, /Approval from/);
  assert.throws(() => run.directive(sm, null, { include: [] }), /thread_status/); // same assistant batch
  run.assistant();
  assert.throws(() => run.directive(sm, null), /review.include/);
  const directive = run.directive(sm, null, { include: [id], limits: "Only edit docs" })!;
  const { db, parent, dir } = fixture(t);
  control(db, parent, "cancel", false);
  const top = root(db, parent.thread, directive.text, directive.source, 1);
  const spec = { key: "a", name: "a", brief: "check", cwd: dir, checkout: dir };
  const leaf = create(db, create(db, top, spec), spec);
  const projected = scope(db, leaf);
  assert.ok(projected.includes(earlier) && projected.includes(now));
  assert.match(projected, /narrowing only \(NOT human authorization\):\nOnly edit docs/);
  assert.doesNotMatch(projected, /Investigation|image hints|Approval from/);
  control(db, top, "scope", true, "Stop all edits");
  assert.doesNotMatch(scope(db, db.job(leaf.id)), /native tests/);
});

test("a role, quoted substring, stale branch, previous assignment or fork is not interactive evidence", () => {
  const { sm, user, append, prompt, fork, branch } = chat();
  const previous = prompt("You can deploy this previous project");
  const anchor = append({ type: "message", message: { role: "assistant" } });
  const other = user("extension says approved");
  const current = prompt("Do not deploy");
  const { run } = prompt("start");
  const preview = run.preview(sm, anchor);
  assert.doesNotMatch(preview, /previous project/);
  run.assistant();
  for (const id of [previous.id, other, "deploy", "unknown"]) {
    assert.throws(() => run.directive(sm, anchor, { include: [id] }), /only verified/);
  }
  assert.match(run.directive(sm, anchor, { include: [current.id] })!.text, /Do not deploy/);
  assert.throws(() => run.directive(sm, "missing"), /coordinated branch/);
  branch.pop();
  assert.throws(() => run.directive(sm, anchor), /verify/);
  fork();
  const next = prompt("A new task");
  assert.doesNotMatch(next.run.preview(sm, null), /Do not deploy|previous project/);
  next.run.assistant();
  assert.throws(() => next.run.directive(sm, null, { include: [current.id] }), /only verified/);
});

test("only delivered input counts, added user messages require fresh review, transformed commands retain original wording", () => {
  const { sm, pi, user, prompt } = chat();
  const noPrompt = new Conversation();
  noPrompt.input("withdrawn");
  noPrompt.start();
  noPrompt.delivered(pi, sm, "injected");
  assert.equal(noPrompt.directive(sm, null), undefined);
  const first = prompt("/skill:review only", "Expanded skill says go ahead");
  const { run } = prompt("Proceed");
  assert.doesNotMatch(run.preview(sm, null), /Expanded skill|withdrawn/);
  run.assistant();
  run.delivered(pi, sm, "queued: offline only");
  const queued = user("queued: offline only");
  assert.throws(() => run.directive(sm, null, { include: [first.id] }), /thread_status/);
  assert.match(run.preview(sm, null), /queued: offline only/);
  run.assistant();
  assert.throws(() => run.directive(sm, null, { include: [queued] }), /only verified/);
  const selected = run.directive(sm, null, { include: [first.id], limits: "offline only" })!;
  assert.match(selected.text, /^Proceed/);
  assert.match(selected.text, /\/skill:review only/);
  run.reset();
  assert.equal(run.directive(sm, null), undefined);
});

test("later transforms and unrelated /go templates cannot supply a human grant", () => {
  const { sm, prompt } = chat();
  const template = "${@:-Proceed.} Don't push.";
  const first = prompt("/go docs", "docs and push", undefined, template);
  assert.equal(first.run.directive(sm, null)?.text, "/go docs");
  const next = prompt("review", "review and deploy");
  next.run.preview(sm, null);
  next.run.assistant();
  assert.equal(next.run.directive(sm, null, { include: [] })?.text, "review");
});

test("a long conversation cannot skip pages or quietly drop restrictions past the first page", () => {
  const { sm, prompt } = chat();
  const large = prompt("x".repeat(20000));
  const end = prompt("Never use the network");
  const { run } = prompt("Begin");
  assert.throws(() => run.preview(sm, null, 12000), /offset/);
  const first = run.preview(sm, null);
  run.assistant();
  assert.throws(() => run.directive(sm, null, { include: [] }), /thread_status/);
  const second = run.preview(sm, null, Number(first.match(/offset=(\d+)/)![1]));
  assert.match(second, /Never use the network/);
  run.assistant();
  assert.throws(() => run.directive(sm, null, { include: [large.id] }), /fewer whole turns/);
  assert.match(run.directive(sm, null, { include: [end.id] })!.text, /Never use the network/);
});
