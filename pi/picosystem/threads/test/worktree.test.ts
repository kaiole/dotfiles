import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { stoppedEarly } from "../mail.ts";
import type { Member } from "../member.ts";
import { claim, recordPane, release } from "../runtime.ts";
import { canPruneWorkers, Store, type Assignment } from "../store.ts";
import { describe } from "../ui.ts";
import { busy, cancel, control, start } from "../work.ts";
import { createWorktree, verifyWorktree } from "../worktree.ts";
import { fixture } from "./fixture.ts";

function setup(t: TestContext, commit = true) {
  const f = fixture(t, 3);
  const { dir, parent, db } = f;
  const cwd = join(dir, "-a $(touch sentinel) #; 'repo'");
  const agentDir = join(dir, "private agent #$();");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  function git(path: string, ...args: string[]) {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=test", "-c", "user.email=t@example.org", ...args],
      { cwd: path, env: { HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" }, encoding: "utf8" }).trim();
  }
  git(cwd, "init", "-q", "--template=");
  writeFileSync(join(cwd, "file"), "clean");
  writeFileSync(join(cwd, ".gitignore"), "ignored\n");
  if (commit) {
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "first");
  }
  busy(db, parent);
  const token = db.runtime(parent.thread)!.token;
  const hooks = { beforeDecision() {}, afterDecision() {} };
  function write<T>(fn: (db: Store) => T) {
    return db.write(() => { db.owner(parent.thread, token); return fn(db); });
  }
  const member = {
    ctx: { cwd }, agentDir, token, current: () => db.current(parent.thread), write,
    guard: async (fn: () => unknown) => fn(),
    async decide(fn: (db: Store, job: Assignment) => unknown) {
      hooks.beforeDecision();
      const result = write(db => fn(db, db.job(parent.id)));
      hooks.afterDecision();
      return result;
    },
  } as unknown as Member;
  const request = { key: "one", name: "name", cwd: ".", brief: "test" };
  function prepare(overrides: Partial<Parameters<typeof createWorktree>[1]> = {}, signal?: AbortSignal) {
    return createWorktree(member, { ...request, ...overrides }, undefined, signal);
  }
  return { ...f, git, cwd, agentDir, prepare, hooks };
}

test("only the inserter prepares; committed bytes, private paths and actual independent checkout locks", async t => {
  const { db, parent, git, cwd, agentDir, prepare, reserve, child } = setup(t);
  writeFileSync(join(cwd, "file"), "dirty");
  for (const name of ["ignored", "untracked"]) writeFileSync(join(cwd, name), "private");
  const hooks = join(cwd, ".git", "hooks");
  mkdirSync(hooks);
  const marker = join(agentDir, "hook-ran");
  writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\necho BAD > "${marker}"\n`, { mode: 0o700 });
  const vars = { GIT_DIR: "/missing", GIT_WORK_TREE: "/missing", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
  for (const [key, value] of Object.entries(vars)) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    process.env[key] = value;
  }
  const [first, retry] = await Promise.all([prepare(), prepare()]);
  assert.equal(first.id, retry.id);
  assert.equal(db.job(first.id).state, "queued");
  const tree = db.worktree(first.thread)!;
  const dest = tree.destination;
  assert.equal(tree.phase, "ready");
  assert.equal(db.thread(first.thread)!.checkout, dest);
  assert.deepEqual(readdirSync(dirname(dest)), [dest.split("/").at(-1)]);
  assert.equal(statSync(dirname(dest)).mode & 0o077, 0);
  assert.equal(statSync(dest).mode & 0o077, 0);
  assert.equal(git(dest, "rev-parse", "HEAD"), tree.base);
  assert.equal(git(dest, "branch", "--show-current"), "");
  assert.equal(readFileSync(join(dest, "file"), "utf8"), "clean");
  assert.equal(readFileSync(join(cwd, "file"), "utf8"), "dirty");
  for (const name of ["ignored", "untracked"]) assert(!existsSync(join(dest, name)));
  assert(!existsSync(marker));
  assert(!existsSync(join(cwd, "sentinel")));
  git(cwd, "commit", "-qam", "advance");
  assert.equal((await prepare()).id, first.id);
  assert.notEqual(git(cwd, "rev-parse", "HEAD"), tree.base);
  await assert.rejects(prepare({ brief: "different" }), /already taken/);
  await assert.rejects(prepare({ model: "test/other" }), /already taken/);
  await assert.rejects(prepare({ thinking: "high" }), /already taken/);
  await assert.rejects(prepare({ cwd: dest }), /already taken/);
  assert.throws(() => child(parent, "one", { cwd: dest, brief: "test" }), /already taken/);
  assert.throws(() => child(parent, "reuse", { cwd: dest, reuse: first.thread }), /cannot be reused/);
  child(parent, "default"); // same checkout as busy coordinator
  const second = await prepare({ key: "second", cwd: dest }); // linked root
  assert.equal(db.worktree(second.thread)!.commonDir, tree.commonDir);
  assert.equal(reserve()!.id, first.thread);
  assert.equal(reserve()!.id, second.thread);
  assert.equal(reserve(), undefined);
  assert.match(db.pending(first.id)[0].content, /report commit IDs/);
  for (const status of [describe(db, parent, false), describe(db, first, true)]) {
    assert(status.includes(tree.base) && status.includes(dest) && status.includes(tree.source));
    assert.match(status, /Retained/);
  }
});

test("reject unsupported settings, unsafe paths and incompatible requests before a decision", async t => {
  const { db, parent, git, cwd, dir, agentDir, prepare, child } = setup(t);
  for (const bad of [{ planned: true }, { parallel: true }, { reuse: parent.thread }]) {
    await assert.rejects(prepare(bad), /fresh, ready/);
  }
  await assert.rejects(prepare({ cwd: dir }), /committed HEAD/);
  mkdirSync(join(cwd, "sub"));
  await assert.rejects(prepare({ cwd: "sub" }), /checkout root/);
  child(parent, "ordinary");
  await assert.rejects(prepare({ key: "ordinary" }), /already taken/);
  const marker = join(agentDir, "filter-ran");
  writeFileSync(join(cwd, ".gitattributes"), "file filter=bad\n");
  git(cwd, "add", ".gitattributes");
  git(cwd, "commit", "-qm", "filter");
  for (const driver of ["smudge", "process"]) {
    const key = `filter.bad.${driver}`;
    git(cwd, "config", key, `echo BAD > "${marker}"`);
    await assert.rejects(prepare(), /Unsupported Git settings/);
    git(cwd, "config", "--unset", key);
  }
  assert(!existsSync(marker));
  assert.equal(db.children(parent.id).length, 1);
  assert(!existsSync(join(agentDir, "thread-worktrees")));
  symlinkSync(cwd, join(agentDir, "thread-worktrees"));
  const job = await prepare();
  assert.match(db.worktree(job.thread)!.error!, /Not a private directory/);
  assert(!existsSync(db.worktree(job.thread)!.destination));
});

test("unborn checkout cannot create an assignment", async t => {
  const { db, parent, prepare } = setup(t, false);
  await assert.rejects(prepare(), /committed HEAD/);
  assert.deepEqual(db.children(parent.id), []);
});

for (const stop of ["cancel", "pause", "scope", "interrupt", "abort", "owner loss"] as const) {
  test(`${stop} during preparation leaves evidence, never activates or retries Git`, async t => {
    const { db, parent, prepare, hooks, reserve } = setup(t);
    const controller = new AbortController();
    let job: Assignment;
    hooks.afterDecision = () => {
      const child = db.children(parent.id)[0];
      if (!child) return;
      job = child;
      hooks.afterDecision = () => {};
      assert.throws(() => start(db, parent, child.id, "start early"), /not prepared/);
      assert(!reserve());
      if (stop === "abort") controller.abort();
      else if (stop === "owner loss") release(db, db.runtime(parent.thread)!, "lost");
      else if (stop === "cancel") assert.match(cancel(db, child, false, parent), /in-flight Git/);
      else if (stop === "pause") {
        control(db, parent, "pause", false);
        control(db, db.job(parent.id), "resume", false);
      } else control(db, child, stop, false, "new limits");
    };
    const prepared = prepare({}, controller.signal);
    if (stop === "owner loss") await assert.rejects(prepared, /active owner/);
    else {
      const first = await prepared;
      assert.equal((await prepare()).id, first.id);
    }
    const tree = db.worktree(job!.thread)!;
    assert.equal(tree.phase, "held");
    assert(!existsSync(tree.destination));
    assert(!reserve());
    assert.match(describe(db, parent, false), /Git may have run/);
    assert.equal(db.pending(job!.id).length, 0);
    if (db.job(job!.id).state === "planned") assert.throws(() => start(db, parent, job!.id, "later"), /not prepared/);
  });
}

test("a late local filter install invalidates preflight before any Git mutation", async t => {
  const { git, prepare, db, hooks, cwd } = setup(t);
  hooks.afterDecision = () => {
    if (!db.get("SELECT 1 FROM worktrees")) return;
    hooks.afterDecision = () => {};
    git(cwd, "config", "filter.new.process", "false");
  };
  const job = await prepare();
  const tree = db.worktree(job.thread)!;
  assert.match(tree.error!, /configuration changed/);
  assert.match(stoppedEarly(db, db.job(job.parent!))!, /Git may have run/);
  assert(!existsSync(tree.destination));
});

test("checkout failure cannot dispatch or adopt a later repaired repository", async t => {
  const { db, cwd, git, prepare, reserve } = setup(t);
  const oid = git(cwd, "rev-parse", "HEAD:file");
  const object = join(cwd, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  renameSync(object, object + "-saved");
  const job = await prepare();
  assert.equal(db.worktree(job.thread)!.phase, "held");
  assert.match(db.worktree(job.thread)!.error!, /failed/);
  renameSync(object + "-saved", object);
  assert.equal((await prepare()).id, job.id);
  assert(!reserve());
  assert.equal(db.worktree(job.thread)!.phase, "held");
});

test("a hold after the Git effect preserves the directory and changed assignment", async t => {
  const { db, prepare, hooks, parent, reserve } = setup(t);
  hooks.beforeDecision = () => {
    const child = db.children(parent.id)[0];
    if (!child || !existsSync(join(db.thread(child.thread)!.cwd, "file"))) return;
    control(db, child, "scope", true, "corrected");
  };
  const job = await prepare();
  const tree = db.worktree(job.thread)!;
  assert.equal(tree.phase, "held");
  assert(existsSync(join(tree.destination, "file")));
  assert.equal(job.constraintsText, "corrected");
  assert(!reserve());
  assert.match(cancel(db, job, false, parent), /worktree/);
  assert(existsSync(tree.destination));
});

test("stale link fails before launch; substitution fails claim; detached commits allowed after admission", async t => {
  const { db, prepare, git, parent, reserve, session, pane, owner, receive } = setup(t);
  const bad = await prepare();
  const dest = db.thread(bad.thread)!.cwd;
  renameSync(dest, dest + "-moved");
  symlinkSync(dest + "-moved", dest);
  assert(!reserve());
  assert.equal(db.job(bad.id).state, "interrupted");
  assert(!db.runtime(bad.thread));
  assert.equal(db.pending(bad.id).length, 0);
  const job = await prepare({ key: "again" });
  const spec = reserve()!;
  recordPane(db, spec, pane);
  const s = { ...session(spec.id), cwd: spec.cwd, checkout: spec.cwd };
  // Simulate a clean tmux launch even when ./check sets a hook override.
  // Fixture Git commands already disable hooks in their own environment.
  const count = process.env.GIT_CONFIG_COUNT;
  t.after(() => {
    if (count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = count;
  });
  process.env.GIT_CONFIG_COUNT = "1";
  assert.throws(() => claim(db, s, owner(spec.token), true), /Remove GIT_CONFIG_COUNT/);
  delete process.env.GIT_CONFIG_COUNT;
  const link = join(s.cwd, ".git");
  const original = readFileSync(link);
  writeFileSync(link, "gitdir: /missing\n");
  assert.throws(() => claim(db, s, owner(spec.token), true), /registration/);
  writeFileSync(link, original);
  const prior = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(dest, ".git");
    assert.throws(() => claim(db, s, owner(spec.token), true), /Remove GIT_DIR/);
  } finally {
    if (prior === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prior;
  }
  claim(db, s, owner(spec.token), true);
  git(s.cwd, "commit", "--allow-empty", "-qm", "before admission");
  assert.throws(() => verifyWorktree(db, s.id), /Expected detached/);
  git(s.cwd, "checkout", "-q", "--detach", db.worktree(s.id)!.base);
  receive(db.job(job.id));
  git(s.cwd, "commit", "--allow-empty", "-qm", "work");
  verifyWorktree(db, s.id);
  assert.match(describe(db, parent, true), /Changed worktree directory/);
});

test("v4 refuses maintenance until upgraded; migration preserves active assignments", t => {
  const { path, parent } = fixture(t);
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE assignments DROP COLUMN model; ALTER TABLE assignments DROP COLUMN thinking");
  old.exec("DROP TABLE worktrees; PRAGMA user_version=4");
  old.close();
  assert(!canPruneWorkers(path, "unused", []));
  const upgraded = new Store(path);
  try {
    assert.equal(upgraded.job(parent.id).thread, parent.thread);
    assert(!upgraded.worktree(parent.thread));
    assert(canPruneWorkers(path, "unused", []));
    assert(!canPruneWorkers(path, parent.thread, []));
  } finally { upgraded.close(); }
});
