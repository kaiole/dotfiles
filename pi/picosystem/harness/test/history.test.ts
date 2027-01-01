import assert from "node:assert/strict";
import { test } from "node:test";
import { commit, mark, scope, state } from "../history.ts";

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
