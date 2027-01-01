import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Run } from "../child.ts";
import { codex } from "../codex.ts";
import { Failure, type Turn } from "../turn.ts";

const threadId = "thread-1", turnId = "turn-2", cwd = "/fixture", text = " --latest \n💡 literal text \n";
const ids = { threadId, turnId }, startedAtMs = 1_700_000_000_000;
const settings = { cwd, sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" };
const thread = { cwd, id: threadId, status: { type: "idle" }, ephemeral: false, turns: [] };
const ready = { ...settings, thread, model: "model-1", sandbox: { type: "readOnly", networkAccess: false } };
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
  async function open(reply: object = ready) {
    const init = await next("initialize");
    assert.deepEqual(init.params, {
      clientInfo: { name: "pi_harness", title: "Pi Harness", version: "1.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false, explicitGatewayOauth: true },
    });
    send({ id: init.id, result: { userAgent: "codex-cli/0.180.0" } });
    assert.equal((await next("initialized")).params, undefined);
    const start = await next(options.resume ? "thread/resume" : "thread/start");
    assert.deepEqual(start.params, { ...settings, ...(options.resume && { threadId: options.resume, excludeTurns: true }),
      ...(options.model && { model: options.model }) });
    send({ id: start.id, result: reply });
  }
  async function prompt() {
    await open();
    const { id, params } = await next("turn/start");
    assert.deepEqual(params, { threadId, input: [{ type: "text", text, text_elements: [] }] });
    return id;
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
  return { sent, output, status, dialogs, input, fail, send, next, open, prompt, start, event, end, ask, success, result };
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
  assert.deepEqual(await f.result, { id: threadId, usage: { input: 8, output: 5, cacheRead: 14, cacheWrite: 0 } });
  assert.deepEqual(f.output, ["hel", "lo", " 🌱", "\n\n", "second"]);
  assert.deepEqual(f.status, ["Command"]);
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
  assert.deepEqual(await f.result, { id: threadId, usage: undefined });
  assert.deepEqual(f.output, [answer.text]);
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
  for (const options of [{ resume: "../../unexpected" }, { model: "--unsafe" }]) {
    const f = fixture(options);
    await assert.rejects(f.result, Failure);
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
  assert.ok(f.dialogs[1].includes(`update "test.txt"\nDiff: ${JSON.stringify(patch.changes[0].diff)}`));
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
  f.event("item/started", { item: patch });
  await f.ask(apply, { ...patchArgs, grantRoot: cwd }, no);
  for (const cmd of ["pwd\x1b[2J", "echo\u202e", "x".repeat(181)]) {
    const id = `bad-${cmd.length}`;
    f.event("item/started", { item: { ...command, command: cmd, id } });
    await f.ask(approve, { ...args, command: cmd, itemId: id }, no);
  }
  for (const [id, changes] of Object.entries({ empty: [], lengthy: [{ ...patch.changes[0], diff: "x".repeat(401) }],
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
  for (const action of ["decline", "patch", "resolved", "missingId"]) {
    let resolve!: (value: boolean) => void;
    const f = fixture({ confirm: () => new Promise(done => { resolve = done; }) });
    await f.start();
    f.event("item/started", { item: patch });
    f.send({ id: 5, method: apply, params: patchArgs });
    if (action === "patch") f.event("item/fileChange/patchUpdated", { itemId: patch.id, changes: [] });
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
