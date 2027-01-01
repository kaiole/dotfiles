import assert from "node:assert/strict";
import test from "node:test";
import { activity } from "../activity.ts";
import type { CodexInfo, Turn } from "../turn.ts";

const secret = "private\x1b[2J\u202e\n";
function fixture() {
  const stop = new AbortController();
  const info: CodexInfo = { model: "known-model", effort: "high" };
  const labels: string[] = [];
  const turn: Turn = {
    cwd: "/private", text: secret, signal: stop.signal,
    status(label) {
      assert.match(label, /^[ -~]{1,100}$/);
      assert.doesNotMatch(label, /private/);
      labels.push(label);
    },
    delta() { assert.fail("progress is not transcript content"); },
    confirm: async () => assert.fail("progress is not an approval"),
  };
  const event = activity(turn, info);
  const plan = (...statuses: string[]) => event("turn/plan/updated", {
    explanation: secret, plan: statuses.map(status => ({ step: secret, status })),
  });
  const diff = (diff: string) => event("turn/diff/updated", { diff });
  const item = (type: string, id: string, status?: string, exitCode?: number) => event(
    status === "inProgress" ? "item/started" : "item/completed", { item: {
      id, type, status, exitCode, cwd: secret, command: secret, changes: [{ path: secret, diff: secret }],
      tool: secret, arguments: secret, query: secret, result: secret, prompt: secret, aggregatedOutput: secret,
    } });
  return { event, plan, diff, item, labels, info, stop, latest: () => labels.at(-1)! };
}

test("tool calls show counts and outcomes, never payloads; duplicate or re-typed events cannot inflate counts", () => {
  const { item, labels, latest } = fixture();
  item("commandExecution", "private1", "inProgress");
  item("commandExecution", "private1", "inProgress");
  item("mcpToolCall", "private1", "failed");
  item("commandExecution", "private1", "completed", 0);
  item("commandExecution", "private1", "failed");
  item("commandExecution", "private1", "inProgress");
  assert.deepEqual(labels, ["Command 1 running", "Command 1 done"]);
  item("commandExecution", "private2", "completed", 1);
  assert.match(latest(), /^Command 2 failed/);
  item("fileChange", "private3", "declined");
  assert.match(latest(), /^File change 1 declined.*Command 2/);
  item("mcpToolCall", "private4", "failed");
  assert.match(latest(), /^MCP 1 failed/);
  item("webSearch", "private5");
  assert.match(latest(), /^Search 1 ended/);
  item("collabAgentToolCall", "private6", "interrupted");
  assert.match(latest(), /^Agent 1 interrupted.*Command 2.*File change 1.*MCP 1.*Search 1/);
  item("commandExecution", "private7", secret);
  assert.match(latest(), /^Command 3 ended/);
});

test("concurrent tool completions use their original number, not the latest call's", () => {
  const { item, latest } = fixture();
  item("commandExecution", "first", "inProgress");
  item("commandExecution", "second", "inProgress");
  item("commandExecution", "first", "failed");
  assert.equal(latest(), "Command 1 failed (2 total)");
  item("commandExecution", "second", "completed");
  assert.equal(latest(), "Command 2 done");
});

test("plan snapshots expose step status, not step text, and stay visible as work continues", () => {
  const { item, plan, latest } = fixture();
  plan("pending", "pending");
  assert.equal(latest(), "Plan 0/2 done, pending");
  plan("completed", "inProgress", "pending");
  assert.equal(latest(), "Plan 1/3 done, step 2 active");
  item("mcpToolCall", "tool", "inProgress");
  assert.match(latest(), /^MCP 1 running.*Plan 1\/3 done, step 2 active/);
  plan("completed", "inProgress", "inProgress");
  assert.match(latest(), /^Plan 1\/3 done, 2 active/);
  plan("completed");
  assert.match(latest(), /^Plan 1\/1 done \| MCP/);
  plan();
  assert.match(latest(), /^Plan cleared/);
  item("mcpToolCall", "tool", "completed");
  assert.equal(latest(), "MCP 1 done");
});

test("turn diffs replace rather than accumulate; skip file headers and still count header-like edits in a hunk", () => {
  const { item, diff, plan, latest } = fixture();
  const header = "diff --git a/private b/private\n--- a/private\n+++ b/private\n@@ -1 +1 @@\n";
  diff(`${header}--- old\n+++ new\n${header}-private\n+private\n+${secret}`);
  assert.equal(latest(), "Diff +3 -2");
  plan("inProgress");
  item("fileChange", "edit", "completed");
  assert.match(latest(), /^File change 1 done.*Plan 0\/1.*Diff \+3 -2/);
  diff(`${header} context\n-private\n`);
  assert.match(latest(), /^Diff \+0 -1.*File change 1 done.*Plan 0\/1/);
  diff("+private\n".repeat(100_000));
  assert.match(latest(), /^Large diff/);
  diff("");
  assert.match(latest(), /^Diff cleared/);
  plan("completed");
  assert.doesNotMatch(latest(), /diff/i);
});

test("last-call tokens and model window are validated independently, never accumulated or treated as billing", () => {
  const { event, info, labels } = fixture();
  const usage = (totalTokens: unknown, modelContextWindow: unknown) => event("thread/tokenUsage/updated", {
    tokenUsage: { total: { totalTokens: 99999 }, last: { totalTokens }, modelContextWindow },
  });
  const initial = { ...info };
  usage(450, 1000);
  assert.deepEqual(info, { ...initial, last: 450, window: 1000 });
  usage(0, null);
  assert.deepEqual(info, { ...initial, last: 0 });
  usage(-1, 1000);
  assert.deepEqual(info, { ...initial, window: 1000 });
  for (const n of [null, undefined, true, "500", NaN, Infinity, 1.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    usage(n, n);
    assert.deepEqual(info, initial);
  }
  usage(2000, 0);
  assert.deepEqual(info, { ...initial, last: 2000 });
  event("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 99999 } } });
  assert.deepEqual(info, initial);
  assert.deepEqual(labels, []);
});

test("ignore malformed or unrelated events; bound state and updates, and stop on abort", () => {
  const { event, plan, diff, item, labels, info, latest, stop } = fixture();
  for (const type of ["agentMessage", "reasoning", "plan", "constructor", "__proto__", secret]) item(type, "id", "failed");
  item("commandExecution", secret, "inProgress");
  for (const method of ["turn/plan/updated", "item/started", "turn/diff/updated", "item/reasoning/textDelta"]) {
    event(method, { plan: [null], item: null, diff: 0, delta: secret });
  }
  plan(secret);
  plan(...Array(257).fill("pending"));
  assert.deepEqual(labels, []);
  for (let i = 0; i < 256; i++) item("commandExecution", `private${i}`, "inProgress");
  assert.equal(labels.length, 256);
  plan(...Array(255).fill("completed"), "inProgress");
  diff("+\n-\n".repeat(65_536));
  item("commandExecution", "private255", "failed");
  assert.match(latest(), /^Command 256 failed.*Plan 255\/256.*Diff \+65536 -65536/);
  for (let i = 256; i < 300; i++) item("commandExecution", `private${i}`, "inProgress");
  assert.match(latest(), /^Command running \(256\+ calls\)/);
  const before = labels.length;
  stop.abort();
  item("commandExecution", "private0", "completed");
  diff("+private"); plan("pending");
  event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 10 } } });
  assert.equal(labels.length, before);
  assert.equal(info.last, undefined);
});
