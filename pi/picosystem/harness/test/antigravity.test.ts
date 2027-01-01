import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { antigravity } from "../antigravity.ts";
import type { Run } from "../child.ts";
import { Failure, type Turn } from "../turn.ts";

const sessionId = "agy-session-1", cwd = "/fixture", text = "  only this\n🔎  ";
const init = { protocolVersion: 1, clientCapabilities: {} };
const session = { cwd, mcpServers: [] };
const legacy = { sessionId, modes: { currentModeId: "auto", availableModes: [{ id: "default" }] } };
const prompt = { sessionId, prompt: [{ type: "text", text }] };
const mode = { sessionId, modeId: "default" };
const end = { stopReason: "end_turn" };
const message = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

type Packet = { id: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number } };

// Only replace the subprocess: both directions still use the production JSON-RPC peer.
function fixture(overrides: Partial<Turn> = {}) {
  const queue: Packet[] = [], output: string[] = [], status: string[] = [];
  const input = new AbortController(), child = new AbortController();
  let deliver!: (packet: unknown) => void, fail!: (reason: unknown) => void;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const launch: Run = (cmd, args, turn, work) => {
    assert.equal(cmd, "agy");
    assert.deepEqual(args, ["acp", "--process-per-session"]);
    return Promise.race([failure, work({
      signal: child.signal, exited: new Promise(() => {}),
      input() { assert.fail("unexpected raw stdin"); },
      send(packet) { queue.push(packet as Packet); },
      onMessage(listener) { deliver = listener; },
      onCancel(listener) { turn.signal.addEventListener("abort", listener); },
    })]).finally(() => child.abort());
  };
  const result = antigravity({
    cwd, text, signal: input.signal, delta(s) { output.push(s); }, status(s) { status.push(s); },
    confirm: async () => false, ...overrides,
  }, launch);
  void result.catch(() => {}); // Some scripts intentionally reject before assertions run.
  function send(packet: object) {
    try { deliver({ jsonrpc: "2.0", ...packet }); } catch (error) { fail(error); }
  }
  async function next(method?: string, params?: unknown) {
    await setImmediate();
    const packet = queue.shift();
    assert.ok(packet, `expected ${method ?? "reply"}`);
    assert.equal(packet.method, method);
    if (params !== undefined) assert.deepEqual(packet.params, params);
    return packet;
  }
  async function respond(method: string, params: unknown, result: unknown) {
    const { id } = await next(method, params);
    send({ id, result });
  }
  const initialize = (agentCapabilities = {}) => respond("initialize", init, { protocolVersion: 1, agentCapabilities });
  async function start() {
    await initialize();
    await respond("session/new", session, legacy);
    await respond("session/set_mode", mode, {});
    return (await next("session/prompt", prompt)).id;
  }
  function update(update: unknown, id = sessionId) {
    send({ method: "session/update", params: { sessionId: id, update } });
  }
  return { result, queue, output, status, send, next, respond, initialize, start, update, input };
}

test("ACP v1: explicit legacy model and mode, literal text only, private updates withheld", async () => {
  const f = fixture({ model: "gemini-id" });
  await f.initialize();
  await f.respond("session/new", session, { ...legacy, models: { availableModels: [{ modelId: "gemini-id" }] } });
  await f.respond("session/set_model", { sessionId, modelId: "gemini-id" }, {});
  await f.respond("session/set_mode", mode, {});
  const { id } = await f.next("session/prompt", prompt);
  f.update(message("foreign"), "different-session");
  f.update({ ...message("thought"), sessionUpdate: "agent_thought_chunk" });
  f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private", annotations: { audience: ["assistant"] } } });
  f.update({ ...message("user"), sessionUpdate: "user_message_chunk" });
  f.update({ sessionUpdate: "tool_call", title: "not a safe label", toolCallId: "id" });
  f.update(message("✓"));
  f.update(message(" text"));
  f.send({ id, result: end });
  assert.deepEqual(await f.result, { id: sessionId });
  assert.deepEqual(f.output, ["✓", " text"]);
  assert.deepEqual(f.status, ["Antigravity tool activity"]);
  assert.deepEqual(f.queue, []);
});

const settings = (currentValue: string, currentMode: string) => ({ configOptions: [
  { id: "vendor-model", category: "model", type: "select", currentValue, options: [{ group: "gemini", options: [{ value: "g1" }] }] },
  { id: "approval_mode", type: "select", currentValue: currentMode, options: [{ value: "default" }] },
] });

test("resume preferred to load; config selections verified before prompting", async () => {
  const f = fixture({ resume: sessionId, model: "g1" });
  await f.initialize({ loadSession: true, sessionCapabilities: { resume: {} } });
  await f.respond("session/resume", { ...session, sessionId }, settings("g2", "auto"));
  await f.respond("session/set_config_option", { sessionId, configId: "vendor-model", value: "g1" }, settings("g1", "auto"));
  await f.respond("session/set_config_option", { sessionId, configId: "approval_mode", value: "default" }, settings("g1", "default"));
  const { id } = await f.next("session/prompt", prompt);
  f.update(message("done"));
  f.send({ id, result: end });
  assert.deepEqual(await f.result, { id: sessionId });
});

test("session/load suppresses replay; auth required fails without fallback or disclosure", async () => {
  const f = fixture({ resume: sessionId });
  await f.initialize({ loadSession: true });
  const load = await f.next("session/load", { ...session, sessionId });
  f.update(message("old"));
  f.send({ id: load.id, result: legacy });
  await f.respond("session/set_mode", mode, {});
  const { id } = await f.next("session/prompt", prompt);
  f.send({ id, error: { code: -32000, message: "not for display" } });
  await assert.rejects(f.result, e => e instanceof Failure && /Sign in/.test(e.message) && !e.message.includes("not for display"));
  assert.deepEqual(f.output, []);
  assert.deepEqual(f.queue, []);
});

test("no fresh fallback, no guessing mode, model, protocol or session identity", async () => {
  const badVersion = fixture();
  await badVersion.respond("initialize", init, { protocolVersion: 2 });
  const unsupported = fixture({ resume: sessionId });
  await unsupported.initialize();
  const mismatch = fixture({ resume: sessionId });
  await mismatch.initialize({ loadSession: true });
  await mismatch.respond("session/load", { ...session, sessionId }, { ...legacy, sessionId: "other" });
  const noMode = fixture();
  await noMode.initialize();
  await noMode.respond("session/new", session, { sessionId });
  const noModel = fixture({ model: "display-name" });
  await noModel.initialize();
  await noModel.respond("session/new", session, { ...legacy, models: { availableModels: [{ modelId: "id", name: "display-name" }] } });
  const refused = fixture();
  await refused.initialize();
  await refused.respond("session/new", session, { sessionId, ...settings("g1", "auto") });
  await refused.respond("session/set_config_option", { sessionId, configId: "approval_mode", value: "default" }, settings("g1", "auto"));
  const drift = fixture();
  await drift.initialize();
  await drift.respond("session/new", session, legacy);
  await drift.respond("session/set_mode", mode, { currentModeId: "auto" });
  for (const f of [badVersion, unsupported, mismatch, noMode, noModel, refused, drift]) {
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.queue, []);
  }
});

const tool = { kind: "execute", toolCallId: "exec", status: "pending", rawInput: { command: "pwd", cwd } };
const options = [{ kind: "allow_always", optionId: "persistent" }, { kind: "allow_once", optionId: "yes-id" },
  { kind: "reject_once", optionId: "no-id" }];
const permission = { method: "session/request_permission", params: { sessionId, toolCall: tool, options } };
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

test("only a correlated, explicitly reviewed one-time permission; callback and prompt IDs may collide", async () => {
  const reviews: string[] = [];
  const f = fixture({ confirm: async (_, details) => { reviews.push(details); return true; } });
  const id = await f.start();
  f.send({ id, method: "fs/read_text_file", params: {} });
  assert.equal((await f.next()).error?.code, -32601);
  f.update({ sessionUpdate: "tool_call", ...tool });
  f.send({ id, ...permission });
  const reply = await f.next();
  assert.equal(reply.id, id);
  assert.deepEqual(reply.result, selected("yes-id"));
  assert.deepEqual(reviews, ['Directory: "/fixture"\nCommand: "pwd"\nMay write files and access the network.']);
  f.send({ id, ...permission });
  assert.deepEqual((await f.next()).result, selected("no-id"));
  assert.equal(reviews.length, 1);
  f.update(message("done"));
  f.send({ id, result: end });
  await f.result;
});

test("reject absent, stale, ambiguous, foreign, mutated and unsafe permissions without prompting", async () => {
  let confirmations = 0;
  const f = fixture({ confirm: async () => { confirmations++; return true; } });
  const id = await f.start();
  const ask = async (params: object, cancelled = false) => {
    f.send({ id, method: permission.method, params: { ...permission.params, ...params } });
    assert.deepEqual((await f.next()).result, cancelled ? { outcome: { outcome: "cancelled" } } : selected("no-id"));
  };
  await ask({});
  f.update({ sessionUpdate: "tool_call", ...tool });
  await ask({ sessionId: "elsewhere" }, true);
  await ask({ toolCall: { ...tool, rawInput: { cwd, command: "changed" } } });
  const bad = { ...tool, toolCallId: "b", rawInput: { cwd, command: "pwd\u001b[2J" } };
  f.update({ sessionUpdate: "tool_call", ...bad });
  await ask({ toolCall: bad });
  const duplicate = { ...tool, toolCallId: "c" };
  f.update({ sessionUpdate: "tool_call", ...duplicate });
  await ask({ toolCall: duplicate, options: [...options, { kind: "allow_always", optionId: "yes-id" }] });
  await ask({ options: [options[0]] }, true);
  assert.equal(confirmations, 0);
  f.update(message("done"));
  f.send({ id, result: end });
  await f.result;
});

test("a declined review or a change while reviewing an ID-only request returns reject_once", async () => {
  for (const changed of [false, true]) {
    let answer!: (yes: boolean) => void;
    const f = fixture({ confirm: () => new Promise(resolve => { answer = resolve; }) });
    const id = await f.start();
    f.update({ sessionUpdate: "tool_call", ...tool });
    const { toolCallId } = tool;
    f.send({ id, method: permission.method, params: { sessionId, options, toolCall: { toolCallId } } });
    await setImmediate();
    if (changed) f.update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
    answer(changed);
    assert.deepEqual((await f.next()).result, selected("no-id"));
    f.update(message("done"));
    f.send({ id, result: end });
    await f.result;
  }
});

test("abort sends session/cancel and invalidates a pending approval", async () => {
  let approve!: () => void;
  const f = fixture({ confirm: () => new Promise(resolve => { approve = () => resolve(true); }) });
  const id = await f.start();
  f.update({ sessionUpdate: "tool_call", ...tool });
  f.send({ id, ...permission });
  await setImmediate();
  f.input.abort();
  approve();
  await f.next("session/cancel", { sessionId });
  assert.deepEqual((await f.next()).result, { outcome: { outcome: "cancelled" } });
  f.send({ id, result: end });
  await assert.rejects(f.result);
});

test("updates in the same packet batch after end_turn cannot supply the answer or trigger review", async () => {
  let reviews = 0;
  const f = fixture({ confirm: async () => { reviews++; return true; } });
  const id = await f.start();
  f.update({ sessionUpdate: "tool_call", ...tool });
  f.send({ id, result: end });
  f.update(message("late"));
  f.send({ id, ...permission });
  await assert.rejects(f.result, Failure);
  assert.deepEqual(f.output, []);
  assert.equal(reviews, 0);
});

test("mode drift, non-text, empty or partial results cannot checkpoint", async () => {
  for (const [update, stopReason] of [
    [{ sessionUpdate: "current_mode_update", currentModeId: "auto" }, "end_turn"],
    [{ sessionUpdate: "config_option_update", ...settings("g1", "auto") }, "end_turn"],
    [{ sessionUpdate: "agent_message_chunk", content: { type: "image" } }, "end_turn"],
    [undefined, "end_turn"], [message("partial"), "max_tokens"],
  ] as const) {
    const f = fixture();
    const id = await f.start();
    if (update) { f.update(message("text")); f.update(update); }
    f.send({ id, result: { stopReason } });
    await assert.rejects(f.result, Failure);
  }
});
