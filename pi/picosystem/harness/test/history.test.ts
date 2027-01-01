import assert from "node:assert/strict";
import { test } from "node:test";
import { commit, configure, mark, scope, state } from "../history.ts";
import type { CodexOptions } from "../turn.ts";

function setup() {
  const entries: any[] = [];
  let leaf: string | null = null;
  const add = (entry: object) => {
    const id = String(entries.length + 1);
    entries.push({ ...entry, id, parentId: leaf });
    leaf = id;
    return id;
  };
  const sm: any = {
    getSessionFile: () => "/test/a.jsonl", getSessionId: () => "session",
    getLeafId: () => leaf, getLeafEntry: () => entries.find(e => e.id === leaf),
    getEntries: () => entries.slice(),
    getBranch() {
      const branch = [];
      let id = leaf;
      while (id) {
        const e = entries.find(e => e.id === id);
        branch.unshift(e);
        id = e.parentId;
      }
      return branch;
    },
  };
  const pi: any = { appendEntry(customType: string, data: unknown) { add({ type: "custom", customType, data }); } };
  const s = scope(sm, "codex", "/repo");
  const reply = () => add({ type: "message", message: { role: "assistant", provider: "harness", model: "codex", stopReason: "stop" } });
  function send(id: string, model?: string) {
    const consumed = mark(pi, sm, s, "spent", model);
    reply();
    commit(pi, sm, s, consumed, id);
    return leaf;
  }
  return { entries, sm, pi, s, add, reply, send, move(id: string | null) { leaf = id; } };
}

test("only a validated checkpoint in this exact session, file, cwd and vendor resumes", () => {
  const { sm, pi, s, send, add } = setup();
  send("native-id", "test-model");
  add({ type: "message", message: { role: "assistant", provider: "another" } });
  mark(pi, sm, { ...s, vendor: "claude" }, "reset");
  assert.deepEqual(state(sm, s), { model: "test-model", resume: "native-id" });
  for (const change of [{ cwd: "/elsewhere" }, { session: "fork" }, { file: "/test/clone" }, { vendor: "claude" as const }]) {
    assert.equal(state(sm, { ...s, ...change }).resume, undefined);
  }
  mark(pi, sm, s, "reset", "other-model");
  assert.deepEqual(state(sm, s), { model: "other-model", fresh: "reset" });
});

test("consume on dispatch; abort, rewind and divergent branches cannot revive a mutated ID", () => {
  const { sm, pi, s, send, move, add } = setup();
  const old = send("same-id", "selected");
  const newer = send("same-id", "selected");
  move(old);
  assert.deepEqual(state(sm, s), { model: "selected", fresh: "branch changed" });
  add({ type: "message", message: { role: "user", content: "branch" } });
  move(newer);
  assert.deepEqual(state(sm, s), { model: "selected", fresh: "branch changed" });
  mark(pi, sm, s, "reset", "sibling-choice");
  move(old);
  assert.deepEqual(state(sm, s), { model: "selected", fresh: "branch changed" });
  const fresh = send("fresh");
  assert.equal(state(sm, s).resume, "fresh");
  mark(pi, sm, s, "spent");
  assert.equal(state(sm, s).resume, undefined);
  move(fresh);
  assert.equal(state(sm, s).resume, undefined);
});

test("reject malformed, unpaired or ambiguous entries rather than searching for older successes", () => {
  const { sm, pi, s, send, entries, reply } = setup();
  send("older");
  send("newer");
  const latest = entries.at(-1);
  const data = latest.data;
  for (const change of [{ version: 2 }, { kind: "unknown" }, { id: "--last" }, { model: "!shell" }, { spent: "wrong" }]) {
    latest.data = { ...data, ...change };
    assert.equal(state(sm, s).resume, undefined);
  }
  latest.data = data;
  entries.at(-2).message.stopReason = "aborted";
  assert.equal(state(sm, s).resume, undefined);
  const spent = mark(pi, sm, s, "spent");
  reply();
  reply();
  assert.throws(() => commit(pi, sm, s, spent, "bogus"));
  assert.equal(state(sm, s).resume, undefined);
});

test("CLI-default preferences survive failed attempts without inserting anything in the settlement sequence", () => {
  const { pi, sm, s, entries, send, add } = setup();
  const options: CodexOptions = { speed: "fast", effort: "new-level" };
  configure(pi, sm, s, undefined, options, false);
  assert.deepEqual(entries.map(e => [e.type, e.customType, e.data.version]), [["custom", "harness.codex.options", 1]]);
  const snapshot = state(sm, s);
  assert.deepEqual(snapshot, { codex: options });
  assert.ok(Object.isFrozen(snapshot.codex));
  options.speed = "standard";
  entries[0] = JSON.parse(JSON.stringify(entries[0]));
  assert.deepEqual(state(sm, s), { codex: { speed: "fast", effort: "new-level" } });
  mark(pi, sm, s, "spent");
  add({ type: "message", message: { role: "assistant", stopReason: "error" } });
  assert.equal(state(sm, s).resume, undefined);
  assert.deepEqual(state(sm, s).codex, snapshot.codex);
  send("first");
  assert.deepEqual(entries.slice(-3).map(e => e.data?.kind ?? e.message.role), ["spent", "assistant", "ready"]);
  assert.deepEqual(state(sm, s), { model: undefined, resume: "first", codex: snapshot.codex });
  mark(pi, sm, s, "spent");
  assert.deepEqual(state(sm, s), { model: undefined, fresh: "previous turn not confirmed", codex: snapshot.codex });
  add({ type: "message", message: { role: "assistant", stopReason: "aborted" } });
  configure(pi, sm, s, undefined, { speed: "standard" }, false);
  assert.equal(state(sm, s).resume, undefined);
  assert.deepEqual(state(sm, s).codex, { speed: "standard" });
});

test("speed and effort changes leave an exact v1 checkpoint intact until a reset", () => {
  const { pi, sm, s, entries, send, add } = setup();
  send("original", "selected");
  add({ type: "usage" });
  for (const options of [{ speed: "ultrafast" }, { speed: "flex", effort: "high" }, { effort: "low" }] as const) {
    configure(pi, sm, s, "selected", options, false);
    assert.deepEqual(state(sm, s), { model: "selected", resume: "original", codex: options });
  }
  assert.equal(entries.filter(e => e.customType === "harness.codex").length, 2);
  send("original", "selected");
  configure(pi, sm, s, "selected", state(sm, s).codex!, true);
  assert.deepEqual(state(sm, s), { model: "selected", fresh: "reset", codex: { effort: "low" } });
  send("new", "selected");
  configure(pi, sm, s, "selected", { speed: "fast", effort: undefined }, true);
  assert.deepEqual(state(sm, s), { model: "selected", fresh: "reset", codex: { speed: "fast" } });
  send("newer", "selected");
  configure(pi, sm, s, "selected", {}, false);
  assert.deepEqual(state(sm, s), { model: "selected", resume: "newer" });
  configure(pi, sm, s, "selected", { speed: "fast" }, false);
  assert.throws(() => configure(pi, sm, s, "other", {}, false));
  configure(pi, sm, s, "other", {}, true);
  assert.deepEqual(state(sm, s), { model: "other", fresh: "reset" });
});

test("restoring CLI effort needs a new thread only after a successful explicit effort turn", () => {
  const { pi, sm, s, send, reply } = setup();
  send("original");
  configure(pi, sm, s, undefined, { effort: "high" }, false);
  assert.equal(state(sm, s).stickyEffort, undefined);
  const spent = mark(pi, sm, s, "spent");
  reply();
  commit(pi, sm, s, spent, "original", { stickyEffort: true, loadedModel: "cli-model" });
  assert.equal(state(sm, s).loadedModel, "cli-model");
  assert.equal(state(sm, s).model, undefined);
  configure(pi, sm, s, undefined, { effort: "low", speed: "standard" }, false);
  assert.equal(state(sm, s).stickyEffort, true);
  configure(pi, sm, s, undefined, { speed: "standard" }, true);
  assert.equal(state(sm, s).stickyEffort, undefined);
  assert.equal(state(sm, s).loadedModel, undefined);
});

test("rewinding and writing sibling entries cannot restore old Fast, effort or IDs", () => {
  const { sm, pi, s, send, move, add } = setup();
  send("original", "chosen");
  configure(pi, sm, s, "chosen", { speed: "fast", effort: "xhigh" }, false);
  const paid = sm.getLeafId();
  configure(pi, sm, s, "chosen", { speed: "standard" }, false);
  const standard = sm.getLeafId();
  const fresh = { model: "chosen", fresh: "branch changed" };
  move(paid);
  assert.deepEqual(state(sm, s), fresh);
  configure(pi, sm, s, "chosen", { effort: "low" }, false);
  assert.deepEqual(state(sm, s), { ...fresh, codex: { effort: "low" } });
  const newer = send("new", "chosen");
  move(standard);
  assert.deepEqual(state(sm, s), fresh);
  add({ type: "label" }); // divergence even without another native entry
  move(newer);
  assert.deepEqual(state(sm, s), fresh);
  send("next", "chosen");
  assert.deepEqual(state(sm, s), { model: "chosen", resume: "next" });
});

test("copying an old paid choice to a new sibling with the very same parent is not an activation", () => {
  const { sm, pi, s, send, move } = setup();
  const original = send("original");
  configure(pi, sm, s, undefined, { speed: "fast" }, false);
  const fast = sm.getLeafEntry();
  configure(pi, sm, s, undefined, {}, false);
  move(original);
  pi.appendEntry(fast.customType, fast.data);
  assert.equal(state(sm, s).codex, undefined);
  assert.equal(state(sm, s).resume, undefined);
});

test("replaying a ready entry after a sibling spent its ID fails even beside the original answer", () => {
  const { sm, pi, s, send, move, entries } = setup();
  configure(pi, sm, s, undefined, { speed: "fast" }, false);
  send("old");
  const ready = entries.at(-1);
  mark(pi, sm, s, "spent");
  move(ready.parentId);
  pi.appendEntry(ready.customType, ready.data);
  assert.equal(state(sm, s).resume, undefined);
  assert.equal(state(sm, s).codex, undefined);
});

test("Codex options cannot cross scopes or affect another native agent", () => {
  const { sm, pi, s, add } = setup();
  const other = scope(sm, "claude", s.cwd);
  const spent = mark(pi, sm, other, "spent", "sonnet");
  add({ type: "message", message: { role: "assistant", provider: "harness", model: "claude", stopReason: "stop" } });
  commit(pi, sm, other, spent, "claude-id");
  configure(pi, sm, s, undefined, { speed: "fast" }, false);
  assert.deepEqual(state(sm, other), { model: "sonnet", resume: "claude-id" });
  assert.throws(() => configure(pi, sm, other, undefined, {}, true));
  for (const change of [{ cwd: "/elsewhere" }, { session: "fork" }, { file: "/test/clone" }, { file: null }]) {
    assert.equal(state(sm, { ...s, ...change }).codex, undefined);
  }
  sm.getSessionId = () => "replacement";
  assert.equal(state(sm, s).codex, undefined);
  assert.throws(() => configure(pi, sm, s, undefined, { speed: "fast" }, true));
});

test("invalid or replayed preferences block fallback to earlier choices or checkpoints", () => {
  const { sm, pi, s, entries, send } = setup();
  send("original");
  configure(pi, sm, s, undefined, { speed: "fast" }, false);
  const fast = entries.at(-1).data;
  configure(pi, sm, s, undefined, { speed: "standard" }, false);
  const latest = entries.at(-1);
  const saved = latest.data;
  const invalid = [null, [], "fast", { speed: "priority" }, { speed: null }, { speed: "Fast" }, { effort: "default" },
    { speed: "fast", effort: "--flag" }, { speed: "fast", effort: "x".repeat(201) }, { speed: "fast", extra: true }];
  for (const options of invalid) assert.throws(() => configure(pi, sm, s, undefined, options as CodexOptions, true));
  assert.throws(() => configure(pi, sm, s, "--bad-model", {}, true));
  assert.equal(sm.getLeafEntry(), latest);
  for (const change of [{ version: 2 }, { model: "other" }, { vendor: "claude" }, { cwd: "/new" }, { file: null },
    { session: "fork" }, { speed: "fast" }, fast, ...invalid.map(options => ({ options }))]) {
    latest.data = { ...saved, ...change };
    assert.equal(state(sm, s).codex, undefined);
    assert.equal(state(sm, s).resume, undefined);
  }
  configure(pi, sm, s, undefined, { speed: "standard" }, false);
  assert.equal(state(sm, s).resume, undefined);
  send("after-recovery");
  assert.deepEqual(state(sm, s), { model: undefined, resume: "after-recovery", codex: { speed: "standard" } });
});

test("reset is a barrier if persisting the choices fails, including for the same model", () => {
  const { sm, pi, s, send } = setup();
  configure(pi, sm, s, "chosen", { speed: "fast", effort: "high" }, true);
  send("old", "chosen");
  const append = pi.appendEntry;
  pi.appendEntry = (type: string, data: unknown) => {
    if (type === "harness.codex.options") throw new Error("disk full");
    append(type, data);
  };
  assert.throws(() => configure(pi, sm, s, "chosen", {}, true));
  assert.deepEqual(state(sm, s), { model: "chosen", fresh: "reset" });
  send("new", "chosen");
  assert.deepEqual(state(sm, s), { model: "chosen", resume: "new" });
});

test("a later valid attempt does not revive choices from before an invalid checkpoint", () => {
  const { sm, pi, s, entries, send } = setup();
  configure(pi, sm, s, undefined, { speed: "fast" }, false);
  send("old");
  entries.at(-2).message.stopReason = "aborted";
  assert.equal(state(sm, s).resume, undefined);
  assert.equal(state(sm, s).codex, undefined);
  send("new");
  assert.deepEqual(state(sm, s), { model: undefined, resume: "new" });
});
