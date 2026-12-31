import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pruneWorkers, WorkerFiles } from "../src/retention.ts";

const day = 86_400_000;
function age(dir: string, days = 100) {
  const then = new Date(Date.now() - days * day);
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) utimesSync(join(dir, file), then, then);
  utimesSync(dir, then, then);
}

function setup(t: TestContext) {
  const agent = mkdtempSync(join(tmpdir(), "delegate-retention-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const base = join(agent, "subagents");
  const sessions = join(agent, "sessions", "--work--");
  mkdirSync(sessions, { recursive: true });
  const configure = (retentionDays: unknown) => writeFileSync(join(agent, "settings.json"), JSON.stringify({ subagents: { retentionDays } }));
  configure(90);
  function group(status = "done", owner?: unknown, id: string = randomUUID(), name = "reader") {
    const dir = join(base, id);
    const task = join(dir, name);
    const session = join(task, "session");
    const sessionId = randomUUID();
    const transcript = join(session, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
    mkdirSync(session, { recursive: true });
    writeFileSync(join(task, "meta.json"), JSON.stringify({ name, status, owner, sessionId, loadout: { agent: "readonly" } }));
    writeFileSync(join(task, "prompt.md"), "instructions");
    writeFileSync(join(task, "result.md"), "answer");
    writeFileSync(transcript, "history");
    age(dir);
    return { dir, id, task, session, transcript, parent: join(sessions, `2026-01-01T00-00-00-000Z_${id}.jsonl`) };
  }
  return { agent, base, sessions, group, configure };
}

test("retire only idle terminal groups, including orphans, never a parent transcript", async t => {
  const { agent, group } = setup(t);
  const saved = group();
  writeFileSync(saved.parent, "parent");
  const then = new Date(Date.now() - 100 * day);
  utimesSync(saved.parent, then, then);
  const orphan = group("failed");
  const cancelled = group("cancelled");
  const current = group();
  const recent = group();
  writeFileSync(recent.parent, "new activity");
  const updated = group();
  writeFileSync(updated.transcript, "recent manual continuation");
  const sibling = group();
  group("queued", undefined, sibling.id, "another");
  const running = group("running");
  const young = group();
  age(young.dir, 89);
  assert.equal(await pruneWorkers(agent, current.id), 3);
  for (const g of [saved, orphan, cancelled]) assert.ok(!existsSync(g.dir));
  for (const g of [current, recent, updated, sibling, running, young]) assert.ok(existsSync(g.transcript));
  assert.ok(existsSync(saved.parent));
  assert.equal(await pruneWorkers(agent, "other"), 0); // daily cooldown
  assert.ok(existsSync(current.dir));
});

test("only explicit global integer retention enables a sweep", async t => {
  const { agent, configure, group } = setup(t);
  const g = group();
  for (const days of [undefined, 0, -1, "1", 0.1, true, 120]) {
    configure(days);
    assert.equal(await pruneWorkers(agent, "other"), 0);
    assert.ok(existsSync(g.dir));
  }
  configure(30);
  assert.equal(await pruneWorkers(agent, "other", undefined, Date.now() + 2 * day), 1);
});

test("open parent or direct worker in another Pi protects the group until idle after close", async t => {
  const { agent, base, group } = setup(t);
  const parent = group();
  const direct = group();
  const files = new WorkerFiles();
  files.resume(base, parent.id, parent.parent);
  files.resume(base, randomUUID(), direct.transcript);
  age(parent.dir);
  age(direct.dir);
  assert.equal(await pruneWorkers(agent, "other"), 0);
  files.close();
  assert.deepEqual(readdirSync(parent.dir), ["reader"]);
  assert.equal(await pruneWorkers(agent, "other", undefined, Date.now() + 2 * day), 0);
  assert.equal(await pruneWorkers(agent, "other", undefined, Date.now() + 95 * day), 2);
});

test("a live cleanup claim blocks continuations; dead markers don't pin a group forever", async t => {
  const { agent, group } = setup(t);
  const active = group();
  const abandoned = group();
  writeFileSync(join(active.dir, `.prune-${process.pid}-${randomUUID()}`), "");
  writeFileSync(join(abandoned.dir, `.open-2147483647-${randomUUID()}`), "");
  const files = new WorkerFiles();
  assert.throws(() => files.open(active.dir), /cleanup in progress/);
  age(active.dir);
  age(abandoned.dir);
  assert.equal(await pruneWorkers(agent, "other"), 1);
  assert.ok(existsSync(active.transcript) && !existsSync(abandoned.dir));
});

test("unrecognized files, symlinks, mismatched and damaged workers are left alone", async t => {
  const { agent, base, group } = setup(t);
  const pinned = group();
  writeFileSync(join(pinned.dir, ".keep"), "");
  const extra = group();
  writeFileSync(join(extra.session, "my-notes.jsonl"), "");
  const broken = group();
  writeFileSync(join(broken.task, "meta.json"), "{");
  const other = group("surprise");
  const linked = group();
  const target = join(agent, "unrelated");
  writeFileSync(target, "outside");
  symlinkSync(target, join(linked.task, "stderr.log"));
  symlinkSync(pinned.dir, join(base, randomUUID()));
  for (const g of [pinned, extra, broken, linked]) age(g.dir);
  const healthy = group();
  assert.equal(await pruneWorkers(agent, "other"), 1);
  for (const g of [pinned, extra, broken, other, linked]) assert.ok(existsSync(g.transcript));
  assert.ok(!existsSync(healthy.dir) && existsSync(target));
});

test("thread ownership requires a positive decision even for an old group", async t => {
  const { agent, group } = setup(t);
  const owner = { assignment: "job", revision: 1 };
  const managed = group("done", owner);
  const snapshot = join(managed.task, `${randomUUID()}-result.md`);
  writeFileSync(snapshot, "full result");
  age(managed.dir);
  assert.equal(await pruneWorkers(agent, "other"), 0);
  const later = Date.now() + 110 * day;
  const busy = group("running", owner);
  const unavailable = group("done", owner);
  const seen = new Map<string, unknown>();
  assert.equal(await pruneWorkers(agent, "other", (id, workers) => {
    seen.set(id, workers.map(w => ({ owner: w.owner, unverified: w.unverified })));
    if (id === unavailable.id) throw new Error("locked");
    if (id === busy.id) return false;
    return true;
  }, later), 1);
  for (const g of [managed, busy, unavailable]) {
    assert.deepEqual(seen.get(g.id), [{ owner, unverified: g === busy }]);
  }
  assert.ok(!existsSync(snapshot) && existsSync(busy.transcript) && existsSync(unavailable.transcript));
});
