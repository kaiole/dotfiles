import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Run } from "../child.ts";
import { codex } from "../codex.ts";
import { Failure, type CodexInfo, type Turn } from "../turn.ts";

const threadId = "thread-1", turnId = "turn-2", cwd = "/fixture", text = " --latest \n💡 literal text \n";
const ids = { threadId, turnId }, startedAtMs = 1_700_000_000_000;
const settings = { cwd, sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" };
const thread = { cwd, id: threadId, status: { type: "idle" }, ephemeral: false, turns: [] };
const ready = { ...settings, thread, model: "model-1", modelProvider: "thread-provider", reasoningEffort: "high",
  serviceTier: "priority", sandbox: { type: "readOnly", networkAccess: false } };
const readback = { model: ready.model, effort: ready.reasoningEffort, serviceTier: ready.serviceTier };
const listed = { id: "internal-id", model: ready.model, displayName: "label", serviceTiers: [{ id: "priority" }],
  supportedReasoningEfforts: [{ reasoningEffort: "high" }] };
const updated = { ...ready, sandboxPolicy: ready.sandbox, effort: "high" };
const started = { turn: { id: turnId, status: "inProgress", error: null, itemsView: "notLoaded", items: [] } };
const finished = { id: turnId, status: "completed", error: null, items: [] };
const answer = { type: "agentMessage", id: "msg-1", phase: "final_answer", text: "hello 🌱" };
const usage = { total: { totalTokens: 27, inputTokens: 22, cachedInputTokens: 14, outputTokens: 5, cacheWriteInputTokens: 0 } };
const command = { type: "commandExecution", id: "call-1", status: "inProgress", command: "pwd", cwd, source: "agent",
  commandActions: [{ type: "unknown", command: "pwd" }] };
const patch = { type: "fileChange", id: "call-2", status: "inProgress",
  changes: [{ path: "test.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" }] };
const approve = "item/commandExecution/requestApproval", apply = "item/fileChange/requestApproval";
const args = { ...ids, startedAtMs, itemId: command.id, command: command.command, cwd, kind: "command",
  commandActions: command.commandActions, approvalId: null, environmentId: null };
const patchArgs = { ...ids, startedAtMs, itemId: patch.id, grantRoot: null };

type Packet = { id: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number } };
// In-memory subprocess only. Exercise the real bidirectional peer, including
// Codex's unversioned envelopes, colliding IDs and coalesced notifications.
function fixture(options: Partial<Turn> = {}) {
  const sent: Packet[] = [], output: string[] = [], status: string[] = [], dialogs: string[] = [];
  const input = new AbortController(), child = new AbortController();
  let receive!: (packet: unknown) => void, fail!: (error: unknown) => void;
  const exited = new Promise<never>((_, reject) => { fail = reject; });
  const launch: Run = (bin, argv, turn, work) => {
    assert.equal(bin, "codex");
    assert.deepEqual(argv, ["app-server", "--stdio"]);
    return Promise.race([exited, work({
      signal: child.signal, exited, onMessage(fn) { receive = fn; },
      send(packet) { sent.push(JSON.parse(JSON.stringify(packet))); },
      input() { assert.fail("expected JSON-RPC"); },
      onCancel(fn) { turn.signal.addEventListener("abort", () => { fn(); fail(new Failure("cancelled")); }); },
    })]).finally(() => child.abort());
  };
  const result = codex({
    cwd, text, signal: input.signal, delta: s => output.push(s), status: s => status.push(s),
    async confirm(title, details) { dialogs.push(`${title}\n${details}`); return true; }, ...options,
  }, launch);
  void result.catch(() => {});
  function send(packet: object) {
    try { receive(packet); } catch (error) { fail(error); child.abort(); }
  }
  async function next(method?: string) {
    await tick();
    const packet = sent.shift();
    assert.ok(packet, `Expected ${method ?? "reply"}`);
    assert.equal(packet.method, method);
    return packet;
  }
  async function initialize(userAgent: unknown = "codex-cli/0.180.0") {
    const init = await next("initialize");
    assert.deepEqual(init.params, {
      clientInfo: { name: "pi_harness", title: "Pi Harness", version: "1.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false, explicitGatewayOauth: true },
    });
    send({ id: init.id, result: { userAgent } });
  }
  async function open(reply: object = ready, userAgent?: string, sameChunk?: () => void) {
    await initialize(userAgent);
    assert.equal((await next("initialized")).params, undefined);
    const start = await next(options.resume ? "thread/resume" : "thread/start");
    assert.deepEqual(start.params, { ...settings, ...(options.resume && { threadId: options.resume, excludeTurns: true }),
      ...(options.model && { model: options.model }),
      ...(options.codex?.effort && { config: { model_reasoning_effort: options.codex.effort } }) });
    send({ id: start.id, result: reply });
    sameChunk?.();
  }
  async function catalog(data: unknown[] = [listed], nextCursor: string | null = null, cursor?: string) {
    const request = await next("model/list");
    assert.deepEqual(request.params, { limit: 50, includeHidden: true, modelProvider: ready.modelProvider, ...(cursor && { cursor }) });
    send({ id: request.id, result: { data, nextCursor } });
  }
  async function feature(name: string, data: unknown[] = [{ name, enabled: true }], nextCursor: string | null = null) {
    const request = await next("experimentalFeature/list");
    assert.deepEqual(request.params, { threadId, names: [name] });
    send({ id: request.id, result: { data, nextCursor } });
  }
  async function inputRequest(tier?: string) {
    const { id, params } = await next("turn/start");
    assert.deepEqual(params, { threadId, input: [{ type: "text", text, text_elements: [] }], ...(tier && { serviceTierForTurn: tier }) });
    return id;
  }
  async function prompt() {
    await open();
    return inputRequest();
  }
  async function start() {
    send({ id: await prompt(), result: started });
    await tick();
  }
  function event(method: string, params: object) {
    const time = method === "item/started" ? { startedAtMs } : method === "item/completed" ? { completedAtMs: startedAtMs + 1 } : {};
    send({ method, params: { ...ids, ...time, ...params } });
  }
  function end(update = {}) { send({ method: "turn/completed", params: { threadId, turn: { ...finished, ...update } } }); }
  async function ask(method: string, params: object, expected: unknown) {
    send({ id: 3, method, params });
    const reply = await next();
    assert.equal(reply.id, 3);
    assert.deepEqual(reply.result, expected);
  }
  function success() { event("item/completed", { item: answer }); end(); return result; }
  return { sent, output, status, dialogs, input, fail, send, next, initialize, open, catalog, feature, inputRequest,
    prompt, start, event, end, ask, success, result };
}

test("Codex: literal turn, early notifications, correlated deltas and final snapshots once, fresh usage", async () => {
  const f = fixture();
  const id = await f.prompt();
  f.event("item/completed", { turnId: "previous", item: answer });
  f.event("item/completed", { threadId: "nested", item: answer });
  f.event("item/started", { item: { ...answer, text: "" } });
  f.event("item/agentMessage/delta", { itemId: answer.id, delta: "hel" });
  f.event("item/agentMessage/delta", { itemId: "other", delta: "private" });
  f.event("item/reasoning/textDelta", { itemId: answer.id, delta: "private" });
  f.event("item/started", { item: { ...command, command: "private" } });
  f.event("item/commandExecution/outputDelta", { itemId: command.id, delta: "private" });
  await f.ask(approve, args, { decision: "decline" }); // same ID as pending turn/start
  assert.deepEqual(f.output, []);
  f.send({ id, result: started });
  await tick();
  assert.deepEqual(f.output, ["hel"]);
  f.event("item/agentMessage/delta", { itemId: answer.id, delta: "lo" });
  f.event("item/completed", { item: answer });
  f.event("thread/tokenUsage/updated", { tokenUsage: usage });
  f.event("turn/completed", { turn: { ...finished, id: "other", status: "failed" } });
  f.end({ itemsView: "full", items: [answer, { ...answer, id: "final", text: "second" }] });
  assert.deepEqual(await f.result, { id: threadId, codex: readback, usage: { input: 8, output: 5, cacheRead: 14, cacheWrite: 0 } });
  assert.deepEqual(f.output, ["hel", "lo", " 🌱", "\n\n", "second"]);
  assert.equal(f.status.length, 1);
  assert.ok(!f.status.join("").includes("private"));
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.sent, []);
});

test("Codex: exact resume and model; early terminal waits for acknowledgement; no cumulative double count", async () => {
  const f = fixture({ resume: threadId, model: ready.model });
  const id = await f.prompt();
  f.event("thread/tokenUsage/updated", { tokenUsage: usage });
  f.end({ items: [answer] });
  assert.deepEqual(f.output, []);
  f.send({ id, result: started });
  assert.deepEqual(await f.result, { id: threadId, codex: readback, usage: undefined });
  assert.deepEqual(f.output, [answer.text]);
});

test("Codex: Fast with CLI model before first prompt and exact resume, checked against the thread's provider every time", async () => {
  for (const resume of [undefined, threadId]) {
    const f = fixture({ resume, codex: { speed: "fast" } });
    await f.open({ ...ready, serviceTier: "default" }, "pi_harness/0.180.0 (Mac OS; arm64) Terminal (pi_harness; 1.0.0)");
    await f.catalog([{ id: ready.model, model: "catalog-default", isDefault: true, serviceTiers: [{ id: "ultrafast" }] }], "opaque");
    await f.catalog([listed], null, "opaque");
    await f.feature("fast_mode");
    f.send({ id: await f.inputRequest("priority"), result: started });
    await tick();
    const result = await f.success();
    assert.deepEqual(result.codex, { ...readback, serviceTier: "default", efforts: ["high"] });
    assert.deepEqual(f.sent, []);
  }
});

test("Codex: Standard overrides native Fast, each advertised speed uses its own ID and gate, no effort reduction", async () => {
  for (const [speed, tier, flag] of [["standard", "default", null], ["fast", "fast", "fast_mode"],
    ["ultrafast", "ultrafast", "ultrafast_mode"], ["flex", "flex", null]] as const) {
    const f = fixture({ model: ready.model, resume: threadId, codex: { speed, effort: "high" } });
    await f.open(ready, "pi_harness/0.181.1");
    await f.catalog([{ ...listed, serviceTiers: [{ id: "ultrafast" }, { id: "fast" }, { id: "flex" }] }]);
    if (flag) await f.feature(flag);
    f.send({ id: await f.inputRequest(tier), result: started });
    await tick();
    f.event("thread/settings/updated", { threadSettings: { ...updated, reasoningEffort: "not-the-field", serviceTier: "priority" } });
    assert.deepEqual((await f.success()).codex, { ...readback, efforts: ["high"] });
    assert.deepEqual(f.sent, []);
  }
});

test("Codex: configured effort only on start and resume, not turn/start; clearing to native defaults sends no controls or probes", async () => {
  for (const resume of [undefined, threadId]) {
    const effort = "future-level";
    const f = fixture({ resume, codex: { effort } });
    await f.open({ ...ready, reasoningEffort: effort });
    await f.catalog([{ ...listed, supportedReasoningEfforts: [{ reasoningEffort: effort }] }]);
    f.send({ id: await f.inputRequest(), result: started });
    await tick();
    assert.deepEqual((await f.success()).codex, { ...readback, effort, efforts: [effort] });

    const inherited = fixture({ resume, codex: {} });
    await inherited.open(ready, "codex-cli/0.179.0");
    inherited.send({ id: await inherited.inputRequest(), result: started });
    await tick();
    assert.deepEqual((await inherited.success()).codex, readback);
  }
});

test("Codex: no explicit speed (including Standard) on unknown, old or prerelease runtimes", async () => {
  for (const userAgent of [null, 180, "pi_harness/0.179.9 terminal/1.0.0 (pi_harness; 1.0.0)",
    "codex-cli/0.180.0-alpha.1", "codex-cli/0.180.0bad", "codex-cli/0.18.1", "0.180.0"]) {
    for (const speed of ["fast", "standard"] as const) {
      const f = fixture({ codex: { speed } });
      await f.initialize(userAgent);
      await assert.rejects(f.result, /0\.180\.0/);
      assert.deepEqual(f.sent, []);
    }
  }
});

test("Codex: reject unsupported or ambiguous effort, tier, feature, model and provider before any text", async () => {
  for (const override of [{ model: "bad model" }, { modelProvider: null }, { modelProvider: "bad provider" },
    { reasoningEffort: null }, { reasoningEffort: "low", effort: "high" },
    ...[{ model: "other" }, { modelProvider: "different" }, { reasoningEffort: "low" }].map(fields => ({ thread: { ...thread, ...fields } }))]) {
    const f = fixture({ codex: { speed: "fast", effort: "high" } });
    await f.open({ ...ready, ...override });
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  for (const data of [[], [{ ...listed, model: "other", id: ready.model, displayName: ready.model }], [listed, listed],
    [{ ...listed, supportedReasoningEfforts: ["high", { reasoningEffort: "other" }] }],
    [{ ...listed, serviceTiers: [{ id: "ultrafast" }, { id: "flex" }], additionalSpeedTiers: ["fast"] }],
    [{ ...listed, serviceTiers: [{ id: "priority" }, { id: "fast" }] }]]) {
    const f = fixture({ codex: { speed: "fast", effort: "high" } });
    await f.open();
    await f.catalog(data);
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  const enabled = { name: "fast_mode", enabled: true };
  for (const data of [[], [enabled, enabled], [{ ...enabled, enabled: "true" }], [{ ...enabled, enabled: false, defaultEnabled: true }],
    [{ ...enabled, name: "ultrafast_mode" }], [enabled]]) {
    const f = fixture({ codex: { speed: "fast" } });
    await f.open();
    await f.catalog();
    await f.feature("fast_mode", data, data.length === 1 && data[0] === enabled ? "next" : null);
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
});

test("Codex: reject early settings drift, an active thread during validation, and rerouting a controlled CLI model", async () => {
  for (const drift of [{ model: "other" }, { modelProvider: "other" }, { effort: "low" }, { effort: undefined },
    { sandboxPolicy: { type: "readOnly", networkAccess: true } }]) {
    const f = fixture({ codex: { effort: "high" } });
    await f.open();
    f.event("thread/settings/updated", { threadSettings: { ...updated, ...drift } });
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  for (const method of ["turn/started", "model/rerouted", "thread/status/changed", "thread/settings/updated"]) {
    const f = fixture({ codex: { speed: "fast" } });
    await f.open();
    await f.next("model/list");
    f.event(method, { status: { type: "active" }, threadSettings: { ...updated, model: "other" } });
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  const f = fixture({ codex: { speed: "fast" } });
  await f.open();
  await f.catalog();
  await f.feature("fast_mode");
  const id = await f.inputRequest("priority");
  f.event("model/rerouted", { toModel: "other" });
  f.send({ id, result: started });
  await assert.rejects(f.result, /rerouted/);
  assert.deepEqual(f.sent, []);
});

test("Codex: preflight rejects a non-idle thread even in the same chunk as its acknowledgement", async () => {
  const f = fixture();
  await f.open(ready, undefined, () => f.event("thread/status/changed", { status: { type: "notLoaded" } }));
  await assert.rejects(f.result, Failure);
  assert.deepEqual(f.sent, []);
});

test("Codex: cancellation during capability checks cannot send a pending prompt", async () => {
  const f = fixture({ codex: { speed: "fast" } });
  await f.open();
  await f.catalog();
  const feature = await f.next("experimentalFeature/list");
  f.input.abort();
  f.send({ id: feature.id, result: { data: [{ name: "fast_mode", enabled: true }], nextCursor: null } });
  await assert.rejects(f.result, Failure);
  assert.deepEqual(f.sent, []);
});

test("Codex: progress and native context wait for exact IDs, stay out of transcript and do not double-count resume usage", async () => {
  const f = fixture({ resume: threadId });
  const id = await f.prompt();
  const tokenUsage = { ...usage, last: { totalTokens: 17 }, modelContextWindow: 100000 };
  f.event("thread/tokenUsage/updated", { tokenUsage });
  f.event("thread/tokenUsage/updated", { turnId: "stale", tokenUsage: usage });
  f.event("thread/settings/updated", { threadId: "foreign", threadSettings: {} });
  f.event("turn/plan/updated", { plan: [{ step: "private", status: "inProgress" }] });
  f.event("turn/diff/updated", { diff: "+private\n" });
  f.event("turn/plan/updated", { turnId: "stale", plan: [] });
  f.event("turn/diff/updated", { threadId: "foreign", diff: "" });
  assert.deepEqual(f.status, []);
  f.send({ id, result: started });
  await tick();
  f.event("thread/settings/updated", { threadSettings: { ...updated, effort: "future", serviceTier: "flex" } });
  assert.deepEqual(await f.success(), { id: threadId, usage: undefined, codex: {
    model: ready.model, effort: "future", serviceTier: "flex", last: 17, window: 100000 } });
  assert.equal(f.status.length, 2);
  assert.ok(!f.status.join("").includes("private"));
  assert.deepEqual(f.output, [answer.text]);
});

test("Codex: live footer binds to the exact turn and keeps only numeric main quota windows", async () => {
  const frames: CodexInfo[] = [];
  const f = fixture({ onCodexInfo(info) { frames.push(info); } });
  const limits = (rateLimits: unknown) => f.send({ method: "account/rateLimits/updated", params: { rateLimits } });
  const primary = { usedPercent: 13, resetsAt: 2000000000, windowDurationMins: 300 };
  const secondary = { ...primary, usedPercent: 37, windowDurationMins: 10080 };
  limits({ primary });
  const id = await f.prompt();
  f.event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 17 }, modelContextWindow: 100000 } });
  assert.deepEqual(frames, []);
  f.send({ id, result: started });
  await tick();
  assert.deepEqual(frames, [readback, { ...readback, last: 17, window: 100000 }]);
  f.event("thread/tokenUsage/updated", { turnId: "stale", tokenUsage: {} });
  f.event("thread/settings/updated", { threadId: "other", threadSettings: { ...updated, effort: "low" } });
  limits({ limitId: "other", primary });
  limits({ primary: { ...primary, resetsAt: "never" }, secondary: { ...secondary, usedPercent: -5 } });
  assert.equal(frames.length, 2);
  limits({ limitId: "codex", primary: { ...primary, private: "secret" }, credits: "secret" });
  limits({ primary: null, secondary });
  f.event("thread/settings/updated", { threadSettings: { ...updated, effort: "persistent" } });
  const expected = { ...readback, last: 17, window: 100000, effort: "persistent", limits: { primary, secondary } };
  assert.deepEqual(frames.at(-1), expected);
  assert.deepEqual((await f.success()).codex, expected);
  limits({ primary: secondary });
  assert.equal(frames.length, 5);
});

test("Codex: a default model reroute updates only the live identity, not the resume checkpoint", async () => {
  const frames: CodexInfo[] = [];
  const f = fixture({ onCodexInfo(info) { frames.push(info); } });
  await f.start();
  f.event("model/rerouted", { toModel: "other", turnId: "previous" });
  f.event("model/rerouted", { toModel: "invalid id" });
  assert.deepEqual(frames, [readback]);
  f.event("model/rerouted", { fromModel: ready.model, toModel: "alternate" });
  assert.equal(frames.at(-1)?.model, "alternate");
  f.event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 8 } } });
  assert.deepEqual(frames.at(-1), { ...readback, model: "alternate", last: 8 });
  assert.deepEqual((await f.success()).codex, { ...readback, last: 8 });
});

test("Codex: never expose untrusted or stale settings in result", async () => {
  const f = fixture();
  await f.open();
  f.event("thread/settings/updated", { threadSettings: { ...updated, model: "private\u001b", effort: "private\n", serviceTier: null } });
  f.send({ id: await f.inputRequest(), result: started });
  await tick();
  assert.deepEqual((await f.success()).codex, {});
});

test("Codex: display summaries cannot replace or complete a reply", async () => {
  const summary = { itemsView: "summary", items: [{ ...answer, text: "hel…" }] };
  const f = fixture();
  await f.start();
  f.event("item/completed", { item: answer });
  f.end(summary);
  await f.result;
  assert.deepEqual(f.output, [answer.text]);

  const missing = fixture();
  await missing.start();
  missing.end(summary);
  await assert.rejects(missing.result, Failure);
  assert.deepEqual(missing.output, []);
});

test("Codex: commentary and partial answers display but cannot checkpoint without a final or legacy reply", async () => {
  for (const phase of ["commentary", "partial_answer"]) {
    const f = fixture();
    await f.start();
    f.event("item/completed", { item: { ...answer, phase } });
    f.end({ itemsView: "notLoaded" });
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.output, [answer.text]);
  }
  for (const phase of ["final_answer", null, undefined]) {
    const f = fixture();
    await f.start();
    f.event("item/completed", { item: { ...answer, id: "progress", phase: "commentary", text: "checking" } });
    f.event("item/completed", { item: { ...answer, phase } });
    f.end({ itemsView: "notLoaded" });
    await f.result;
    assert.deepEqual(f.output, ["checking", "\n\n", answer.text]);
  }
});

test("Codex: fail closed on an unverified thread, model, directory or permissions before sending any prompt", async () => {
  for (const override of [{ model: "different" }, { approvalPolicy: "never" }, { approvalsReviewer: "auto_review" },
    { cwd: "/elsewhere" }, { sandbox: { type: "workspaceWrite", networkAccess: false } },
    { sandbox: { type: "readOnly" } }, { sandbox: { ...ready.sandbox, networkAccess: true } },
    { sandbox: { ...ready.sandbox, writableRoots: [cwd] } },
    ...[{ id: "other" }, { id: "invalid id" }, { model: "wrong" }, { status: { type: "active" } }, { status: {} }, { cwd: "/elsewhere" },
      { ephemeral: true }, { turns: [started.turn] }].map(update => ({ thread: { ...thread, ...update } }))]) {
    const f = fixture({ resume: threadId, model: ready.model });
    await f.open({ ...ready, ...override });
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
  for (const options of [{ resume: "../../unexpected" }, { model: "--unsafe" },
    { codex: { effort: "default" } }, { codex: { effort: "bad effort" } }, { codex: { speed: "other" as never } }]) {
    const f = fixture(options);
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.sent, []);
  }
});

test("Codex: an effort or speed override cannot silently switch the model restored by this thread", async () => {
  for (const codex of [{ effort: "high" }, { speed: "fast" as const }]) {
    const f = fixture({ resume: threadId, loadedModel: "previous", codex });
    await f.open();
    await assert.rejects(f.result, /changed the resumed model/);
    assert.deepEqual(f.sent, []);
  }
});

test("Codex: no replay after an RPC failure, no server detail in the error", async () => {
  const f = fixture({ resume: threadId });
  const id = await f.prompt();
  f.send({ id, error: { code: -32000, message: "private server output" } });
  await assert.rejects(f.result, e => e instanceof Failure && !e.message.includes("private"));
  assert.deepEqual(f.sent, []);
});

test("Codex: only explicitly confirmed one-time command or complete patch; never accept twice", async () => {
  const f = fixture();
  await f.start();
  f.event("item/started", { item: command });
  await f.ask(approve, args, { decision: "accept" });
  await f.ask(approve, args, { decision: "decline" });
  f.event("item/started", { item: patch });
  await f.ask(apply, patchArgs, { decision: "accept" });
  assert.equal(f.dialogs.length, 2);
  assert.match(f.dialogs[0], /outside the read-only sandbox once.*\nDirectory: "\/fixture"\nCommand: "pwd"/);
  assert.ok(f.dialogs[1].includes("test.txt") && f.dialogs[1].includes("-a") && f.dialogs[1].includes("+b"));
  await f.success();
});

test("Codex: deny unknown or unsupported callbacks, foreign, incomplete, unsafe or wider approvals", async () => {
  const f = fixture();
  await f.start();
  const no = { decision: "decline" };
  await f.ask(approve, args, no);
  f.event("item/started", { item: command });
  for (const [i, update] of [{ threadId: "other" }, { turnId: "other" }, { itemId: "other" }, { kind: "writeStdin" },
    { command: "else" }, { cwd: "/other" }, { additionalPermissions: {} }, { networkApprovalContext: {} },
    { environmentId: "remote" }, { unknownScope: "permanent" }].entries()) {
    const itemId = `unsafe-${i}`;
    f.event("item/started", { item: { ...command, id: itemId } });
    await f.ask(approve, { ...args, itemId, ...update }, no);
  }
  f.event("item/completed", { item: command });
  await f.ask(approve, args, no);
  for (const key of ["environmentId", "pluginId", "scriptPath", "additionalPermissions"]) {
    f.event("item/started", { item: { ...command, id: key, [key]: "other" } });
    await f.ask(approve, { ...args, itemId: key }, no);
  }
  f.event("item/started", { item: patch });
  await f.ask(apply, { ...patchArgs, grantRoot: cwd }, no);
  for (const cmd of ["pwd\x1b[2J", "echo\u202e", "x".repeat(181)]) {
    const id = `bad-${cmd.length}`;
    f.event("item/started", { item: { ...command, command: cmd, id } });
    await f.ask(approve, { ...args, command: cmd, itemId: id }, no);
  }
  for (const [id, changes] of Object.entries({ empty: [], lengthy: [{ ...patch.changes[0], diff: "x".repeat(100_000) }],
    move: [{ ...patch.changes[0], kind: { type: "update", move_path: "elsewhere" } }] })) {
    f.event("item/started", { item: { ...patch, id, changes } });
    await f.ask(apply, { ...patchArgs, itemId: id }, no);
  }
  await f.ask("item/permissions/requestApproval", ids, { permissions: {}, scope: "turn" });
  await f.ask("item/tool/requestUserInput", ids, { answers: {} });
  await f.ask("item/tool/call", ids, { contentItems: [], success: false });
  await f.ask("mcpServer/elicitation/request", ids, { action: "decline", content: null, _meta: null });
  await f.ask("execCommandApproval", ids, { decision: "abort" });
  f.send({ id: 42, method: "account/chatgptAuthTokens/refresh", params: {} });
  assert.equal((await f.next()).error?.code, -32601);
  assert.deepEqual(f.dialogs, []);
  await f.success();
});

test("Codex: approve a complete larger patch once, never a changed, reused, or prematurely requested operation", async () => {
  const f = fixture();
  const start = await f.prompt();
  f.event("item/started", { item: patch });
  await f.ask(apply, patchArgs, { decision: "decline" });
  f.send({ id: start, result: started });
  await f.ask(apply, patchArgs, { decision: "decline" });
  for (const itemId of ["updated", "duplicate", "different-type", "early", "broader"]) {
    const item = { ...patch, id: itemId }, params = { ...patchArgs, itemId };
    if (itemId === "updated") f.event("item/fileChange/patchUpdated", { itemId, changes: [] });
    if (itemId === "early") await f.ask(apply, params, { decision: "decline" });
    f.event("item/started", { item });
    if (itemId === "duplicate") f.event("item/started", { item });
    if (itemId === "different-type") f.event("item/started", { item: { type: "webSearch", id: itemId } });
    if (itemId === "broader") await f.ask(apply, { ...params, grantRoot: cwd }, { decision: "decline" });
    await f.ask(apply, params, { decision: "decline" });
  }
  assert.deepEqual(f.dialogs, []);
  const diff = "+first\n" + "+hello\n".repeat(500) + "+last\n";
  f.event("item/started", { item: { ...patch, id: "long", changes: [{ ...patch.changes[0], diff }] } });
  await f.ask(apply, { ...patchArgs, itemId: "long" }, { decision: "accept" });
  await f.ask(apply, { ...patchArgs, itemId: "long" }, { decision: "decline" });
  assert.equal(f.dialogs.length, 1);
  assert.ok(f.dialogs[0].includes("+first") && f.dialogs[0].includes("+last"));
  assert.equal(f.dialogs[0].split("+hello").length, 501);
  await f.success();
});

test("Codex: an unidentifiable patch update invalidates even a buffered operation", async () => {
  const f = fixture();
  const start = await f.prompt();
  f.event("item/started", { item: patch });
  f.event("item/fileChange/patchUpdated", { threadId: undefined, itemId: patch.id, changes: [] });
  f.send({ id: start, result: started });
  await tick();
  await f.ask(apply, patchArgs, { decision: "decline" });
  assert.deepEqual(f.dialogs, []);
  await f.success();
});

test("Codex: resolving a separate denied request leaves the current approval intact", async () => {
  let resolve!: (value: boolean) => void;
  const f = fixture({ confirm: () => new Promise(done => { resolve = done; }) });
  await f.start();
  f.event("item/started", { item: command });
  f.send({ id: "3", method: approve, params: args });
  f.event("item/started", { item: patch });
  await f.ask(apply, patchArgs, { decision: "decline" }); // numeric 3, not string "3"
  f.send({ method: "serverRequest/resolved", params: { threadId, requestId: 3 } });
  resolve(true);
  const reply = await f.next();
  assert.equal(reply.id, "3");
  assert.deepEqual(reply.result, { decision: "accept" });
  await f.success();
});

test("Codex: declining or changing a patch during the dialog cannot grant permission", async () => {
  for (const action of ["decline", "patch", "resolved", "missingId", "duplicate", "restarted", "completed", "permissions",
    "missingThread", "missingItem", "unboundRequest"]) {
    let resolve!: (value: boolean) => void;
    const f = fixture({ confirm: () => new Promise(done => { resolve = done; }) });
    await f.start();
    f.event("item/started", { item: patch });
    f.send({ id: 5, method: apply, params: patchArgs });
    if (action === "patch") f.event("item/fileChange/patchUpdated", { itemId: patch.id, changes: [] });
    if (action === "duplicate") await f.ask(apply, patchArgs, { decision: "decline" });
    if (action === "unboundRequest") await f.ask(apply, { ...patchArgs, turnId: null }, { decision: "decline" });
    if (action === "missingThread") f.send({ method: "serverRequest/resolved", params: { requestId: 5 } });
    if (action === "missingItem") f.event("item/fileChange/patchUpdated", { changes: [] });
    if (action === "permissions") await f.ask("item/permissions/requestApproval", patchArgs, { permissions: {}, scope: "turn" });
    if (action === "restarted") f.event("item/started", { item: patch });
    if (action === "completed") f.event("item/completed", { item: patch });
    if (action === "resolved") f.send({ method: "serverRequest/resolved", params: { threadId, requestId: 5 } });
    if (action === "missingId") f.send({ method: "serverRequest/resolved", params: { threadId } });
    resolve(action !== "decline");
    assert.deepEqual((await f.next()).result, { decision: "decline" });
    await f.success();
  }
});

test("Codex: best-effort turn/interrupt before teardown, no grant after abort", async () => {
  let resolve!: (value: boolean) => void;
  const f = fixture({ confirm: () => new Promise(done => { resolve = done; }) });
  await f.start();
  f.event("item/started", { item: command });
  f.send({ id: 7, method: approve, params: args });
  f.input.abort();
  resolve(true);
  assert.deepEqual((await f.next("turn/interrupt")).params, ids);
  await assert.rejects(f.result, /cancelled/);
  assert.deepEqual(f.sent, []);
});

test("Codex: partial, contradictory, empty, failed, interrupted or policy-drifted turns cannot checkpoint", async () => {
  for (const outcome of ["partial", "changed", "duplicate", "empty", "failed", "interrupted", "error", "drift", "reroute", "disconnect"]) {
    const f = fixture({ model: ready.model });
    await f.start();
    if (outcome === "partial" || outcome === "changed") {
      f.event("item/started", { item: { ...answer, text: "" } });
      f.event("item/agentMessage/delta", { itemId: answer.id, delta: "partial" });
    }
    if (outcome !== "partial" && outcome !== "empty") f.event("item/completed", { item: answer });
    if (outcome === "disconnect") f.fail(new Failure("disconnected"));
    else if (outcome === "drift") f.event("thread/settings/updated", { threadSettings: { ...ready, sandboxPolicy: { type: "dangerFullAccess" } } });
    else if (outcome === "reroute") f.event("model/rerouted", { toModel: "different" });
    else if (outcome === "duplicate") f.end({ items: [{ ...answer, text: "different" }] });
    else if (outcome === "error") f.event("error", { willRetry: false, error: { message: "private" } });
    else f.end(outcome === "failed" || outcome === "interrupted" ? { status: outcome } : {});
    await assert.rejects(f.result, e => e instanceof Failure && !e.message.includes("private"));
  }
});
