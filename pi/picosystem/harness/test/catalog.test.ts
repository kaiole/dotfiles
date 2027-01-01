import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { discover } from "../catalog.ts";
import type { Run } from "../child.ts";
import { Failure } from "../turn.ts";

const cwd = "/fixture";
type Packet = { method?: string; params?: unknown; id?: string | number; error?: { code: number } };
function probe() {
  const sent: Packet[] = [];
  const input = new AbortController(), child = new AbortController();
  let send!: (packet: unknown) => void;
  const launch: Run = async (command, args, turn, work) => {
    assert.equal(command, "codex");
    assert.deepEqual(args, ["app-server", "--stdio"]);
    assert.equal(turn.cwd, cwd);
    assert.equal(turn.text, "");
    turn.signal.addEventListener("abort", () => child.abort());
    try {
      return await work({
        signal: child.signal, exited: new Promise(() => {}), onMessage(fn) { send = fn; },
        send(packet) { sent.push(JSON.parse(JSON.stringify(packet))); },
        input() { assert.fail("no stdin prompt"); }, onCancel() { assert.fail("no interrupt"); },
      });
    } finally { child.abort(); }
  };
  const result = discover(cwd, input.signal, launch);
  void result.catch(() => {});
  async function next(method?: string) {
    await tick();
    const packet = sent.shift();
    assert.ok(packet);
    assert.equal(packet.method, method);
    return packet;
  }
  async function begin() {
    const init = await next("initialize");
    assert.deepEqual(init.params, {
      clientInfo: { name: "pi_harness", title: "Pi Harness", version: "1.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false, explicitGatewayOauth: true },
    });
    send({ id: init.id, result: { userAgent: "pi_harness/0.180.0 (Mac OS; arm64) Terminal (pi_harness; 1.0.0)" } });
    assert.equal((await next("initialized")).params, undefined);
  }
  async function page(result: unknown, cursor?: string) {
    const request = await next("model/list");
    assert.deepEqual(request.params, { limit: 50, includeHidden: false, ...(cursor && { cursor }) });
    send({ id: request.id, result });
  }
  return { begin, page, input, child, next, sent, send, result };
}

test("Codex picker: bounded model/list only; wire names, string efforts, recognized unambiguous speeds, no CLI defaults", async () => {
  const f = probe();
  await f.begin();
  const nextCursor = "opaque:+/=";
  await f.page({ data: [
    { id: "private-id", model: "actual", isDefault: true, hidden: false, displayName: "private label", description: "private info",
      defaultReasoningEffort: "private", defaultServiceTier: "priority", additionalSpeedTiers: ["private"],
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "future-level" }, { reasoningEffort: "high" },
        "private", { reasoningEffort: "bad\n" }, { reasoningEffort: { id: "private" } }, null, { reasoningEffort: "default" }],
      serviceTiers: [{ id: "priority", name: "localized" }, { id: "ultrafast" }, { id: "flex" }, { id: "unknown" }] },
    { model: "hidden", hidden: true }, { model: "duplicate" }, { model: "default" }, { id: "not-wire" }, null,
  ], nextCursor });
  await f.page({ data: [
    { model: "duplicate" }, { model: "duplicate" }, { model: "bad\x1b[2J" }, { model: "m".repeat(201) },
    { model: "ambiguous", serviceTiers: [{ id: "fast" }, { id: "priority" }, { id: "fast" }] },
    { model: "deprecated", additionalSpeedTiers: ["fast"], serviceTiers: [{ id: "not-fast", name: "Fast" }] },
    { model: "second", serviceTiers: [{ id: "fast" }] },
  ], nextCursor: null }, nextCursor);
  assert.deepEqual(await f.result, [
    { model: "actual", efforts: ["high", "future-level"], speeds: ["standard", "fast", "ultrafast", "flex"] },
    { model: "ambiguous", efforts: [], speeds: ["standard"] },
    { model: "deprecated", efforts: [], speeds: ["standard"] },
    { model: "second", efforts: [], speeds: ["standard", "fast"] },
  ]);
  assert.equal(f.child.signal.aborted, true);
  assert.deepEqual(f.sent, []);
});

test("Codex picker: reject callbacks with no approvals, account reads, or raw error details", async () => {
  const f = probe();
  await f.begin();
  const request = await f.next("model/list");
  for (const method of ["item/fileChange/requestApproval", "account/chatgptAuthTokens/refresh", "item/tool/requestUserInput"]) {
    f.send({ id: request.id, method, params: { text: "private" } });
    const reply = await f.next();
    assert.equal(reply.error?.code, -32601);
    assert.ok(!JSON.stringify(reply).includes("private"));
  }
  f.send({ id: request.id, error: { code: -32000, message: "private" } });
  await assert.rejects(f.result, e => e instanceof Failure && !e.message.includes("private"));
  assert.deepEqual(f.sent, []);
});

test("Codex picker: reject malformed, repeated, truncated and oversized pages rather than expose partial results", async () => {
  for (const reply of [null, { data: {} }, { data: [] }, { data: [], nextCursor: "" },
    { data: [], nextCursor: "1" }, { data: [], nextCursor: "x".repeat(513) },
    { data: Array(51).fill({}), nextCursor: null },
    { data: [{ model: "actual", serviceTiers: Array(33).fill({}) }], nextCursor: null },
    { data: [{ model: "actual", supportedReasoningEfforts: Array(65).fill({}) }], nextCursor: null }]) {
    const f = probe();
    await f.begin();
    await f.page({ data: [{ model: "previous" }], nextCursor: "1" });
    await f.page(reply, "1");
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  const f = probe();
  await f.begin();
  for (let i = 0; i < 8; i++) await f.page({ data: [], nextCursor: `${i + 1}` }, i ? `${i}` : undefined);
  await assert.rejects(f.result, Failure);
  assert.deepEqual(f.sent, []);
});

test("Codex picker: cancellation before launch and during discovery", async () => {
  await assert.rejects(discover(cwd, AbortSignal.abort(), () => assert.fail("unexpected launch")), Failure);
  const f = probe();
  await f.begin();
  await f.next("model/list");
  f.input.abort();
  await assert.rejects(f.result, Failure);
  assert.deepEqual(f.sent, []);
});

test("Codex picker: one short deadline across initialization and all pages, then cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = probe();
  t.mock.timers.tick(9000);
  await f.begin();
  await f.page({ data: [{ model: "a" }], nextCursor: "1" });
  await f.next("model/list");
  t.mock.timers.tick(1000);
  await assert.rejects(f.result, /took too long/);
  assert.equal(f.child.signal.aborted, true);
  assert.deepEqual(f.sent, []);
});
