import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import { antigravity } from "../antigravity.ts";
import { run, type Child } from "../child.ts";
import { rpc, RpcError, Unsupported } from "../rpc.ts";
import { Failure, type Turn } from "../turn.ts";

function fixture(t: TestContext, body: string, executable = "claude") {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-harness-cli-")));
  const env = process.env;
  // No real command or vendor environment anywhere on the fixture's PATH.
  process.env = { HOME: cwd, PATH: cwd, PI_PROVIDER: "mock", PI_THREADS_TOKEN: "mock", AI_AGENT: "pi", CODEX_HOME: cwd };
  t.after(() => { process.env = env; rmSync(cwd, { recursive: true, force: true }); });
  writeFileSync(join(cwd, executable), `#!${process.execPath}\nconst fs = require('node:fs');\n${body}`, { mode: 0o700 });
  const controller = new AbortController();
  const turn: Turn = {
    cwd, text: "literal\n☂ $()\0", signal: controller.signal,
    delta() {}, status() {}, async confirm() { return false; },
  };
  return { turn, controller, file: (name: string) => join(cwd, name) };
}

async function collect(child: Child) {
  const packets: unknown[] = [];
  child.onMessage(p => packets.push(p));
  await child.exited;
  return packets;
}

test("literal stdin, argv, cwd, stripped Pi environment, split UTF-8 and drained final record", async t => {
  const { turn } = fixture(t, `
    const text = fs.readFileSync(0, 'utf8');
    const {PI_PROVIDER, PI_THREADS_TOKEN, AI_AGENT, CODEX_HOME} = process.env;
    const b = Buffer.from(JSON.stringify({text, args: process.argv.slice(2), cwd: process.cwd(),
      PI_PROVIDER, PI_THREADS_TOKEN, AI_AGENT, CODEX_HOME}) + '\\r\\n{"ok":true}\\n');
    const split = b.indexOf('☂') + 1;
    process.stdout.write(b.subarray(0, split));
    setTimeout(() => process.stdout.write(b.subarray(split)), 10);
  `);
  const args = ["--model", "some $(literal) 'argument'"];
  let disconnected = 0;
  turn.onDisconnect = () => { disconnected++; };
  const result = await run("claude", args, turn, async child => {
    child.input(turn.text);
    const records = await collect(child);
    assert.ok(child.signal.aborted);
    return records;
  });
  assert.equal(disconnected, 1);
  assert.deepEqual(result, [{ text: turn.text, args, cwd: turn.cwd, CODEX_HOME: turn.cwd }, { ok: true }]);
});

test("no launch when already aborted; missing executable gives static guidance", async t => {
  const { turn, controller, file } = fixture(t, `fs.writeFileSync('started', '');`);
  await assert.rejects(run("agy", [], turn, collect), /agy.*official CLI.*PATH/);
  await assert.rejects(run("claude", [], { ...turn, text: "\ud800" }, collect), /Unicode/);
  controller.abort();
  await assert.rejects(run("claude", [], turn, collect), /cancelled/);
  assert.equal(existsSync(file("started")), false);
});

test("malformed, partial, oversized, non-UTF8, listener errors and bad exits fail privately", async t => {
  const { turn } = fixture(t, `
    process.stderr.write('private detail'.repeat(100000));
    switch (process.argv[2]) {
      case 'fragment': process.stdout.write('{}\\n{"private":true}'); break;
      case 'syntax': process.stdout.write('{private}\\n'); break;
      case 'encoding': process.stdout.write(Buffer.from('{"x":"\\xff"}\\n','latin1')); break;
      case 'scalar': console.log('null'); break;
      case 'long': process.stdout.write(' '.repeat(5 * 1024 * 1024)); break;
      case 'exit': process.exitCode = 17; break;
      default: console.log('{}');
    }
  `);
  const safe = (e: unknown) => e instanceof Failure && !/private/.test(e.message);
  for (const arg of ["fragment", "syntax", "encoding", "scalar", "long", "exit"]) {
    await assert.rejects(run("claude", [arg], turn, collect), safe, arg);
  }
  await assert.rejects(run("claude", [], turn, async child => {
    child.onMessage(() => { throw new Error("private"); });
    await child.exited;
  }), safe);
  await assert.rejects(run("claude", [], turn, async child => {
    child.input("x".repeat(9 * 1024 * 1024));
    await child.exited;
  }), /input limit/);
});

test("a slow trickle of bytes cannot refresh the whole-record idle deadline", { timeout: 5000 }, async t => {
  const { turn } = fixture(t, `
    setInterval(() => process.stdout.write(' '), 20);
    setTimeout(() => process.exit(1), 2000);
  `);
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => schedule(fn, ms === 300_000 ? 500 : ms));
  await assert.rejects(run("claude", [], turn, collect), /No native CLI event/);
});

test("a terminal RPC can stop a running CLI, but not hide a bad exit or trailing fragment", async t => {
  const { turn } = fixture(t, `
    const mode = process.argv[2];
    process.stdin.once('data', data => {
      const {id} = JSON.parse(data);
      process.stdout.write(JSON.stringify({id, result: {ok: true}}) + '\\n' + (mode === 'fragment' ? '{}' : ''));
      if (mode === 'exit') process.exitCode = 1;
      else setTimeout(() => process.exit(2), 5000);
    });
  `);
  const call = (mode: string) => run("claude", [mode], turn, child => {
    const peer = rpc(child, { notify() {}, async request() { throw new Unsupported(); } });
    return peer.request("terminal", {});
  });
  assert.deepEqual(await call("ok"), { ok: true });
  await assert.rejects(call("exit"), Failure);
  await assert.rejects(call("fragment"), /Incomplete/);
});

test("clean EOF cannot strand work or a pending decision", { timeout: 5000 }, async t => {
  const { turn } = fixture(t, `console.log('{}');`);
  const order: string[] = [];
  turn.onDisconnect = () => order.push("dismiss");
  await assert.rejects(run("claude", [], turn, async child => {
    child.onMessage(() => order.push("ask"));
    child.signal.addEventListener("abort", () => order.push("abort"));
    await new Promise(() => {});
  }), /stopped/);
  assert.deepEqual(order, ["ask", "abort", "dismiss"]);
});

test("cancel sends native interrupt before disconnect and escalates against a stubborn CLI", { timeout: 5000 }, async t => {
  const { turn, controller, file } = fixture(t, `
    process.on('SIGTERM', () => fs.writeFileSync('term', ''));
    setTimeout(() => process.exit(2), 6000);
    const lines = require('node:readline').createInterface({input: process.stdin});
    lines.on('line', line => {
      const packet = JSON.parse(line);
      if (packet.method === 'start') console.log(JSON.stringify({method: 'ready'}));
      else fs.writeFileSync('interrupt', line);
    });
  `);
  const order: string[] = [];
  turn.onDisconnect = () => order.push("disconnect");
  await assert.rejects(run("claude", [], turn, async child => {
    const peer = rpc(child, { notify() { controller.abort(); }, async request() { throw new Unsupported(); } });
    child.onCancel(() => {
      order.push("interrupt");
      void peer.request("interrupt", { id: 123 });
    });
    await peer.request("start", {});
  }), /cancelled/);
  assert.deepEqual(order, ["interrupt", "disconnect"]);
  assert.deepEqual(JSON.parse(readFileSync(file("interrupt"), "utf8")),
    { jsonrpc: "2.0", id: 2, method: "interrupt", params: { id: 123 } });
  assert.ok(existsSync(file("term")));
});

test("ACP cancellation answers the pending permission before closing the real pipe", { timeout: 5000 }, async t => {
  const { turn, controller, file } = fixture(t, `
    const sessionId = 'test';
    const send = packet => console.log(JSON.stringify({jsonrpc: '2.0', ...packet}));
    const lines = require('node:readline').createInterface({input: process.stdin});
    lines.on('line', line => {
      const {id, method} = JSON.parse(line);
      if (method === 'initialize') send({id, result: {protocolVersion: 1}});
      else if (method === 'session/new') send({id, result: {sessionId, modes: {availableModes: [{id: 'default'}]}}});
      else if (method === 'session/set_mode') send({id, result: {}});
      else if (method === 'session/prompt') {
        const toolCall = {kind: 'execute', toolCallId: 'run', status: 'pending', rawInput: {command: 'pwd', cwd: process.cwd()}};
        send({method: 'session/update', params: {sessionId, update: {sessionUpdate: 'tool_call', ...toolCall}}});
        send({id: 20, method: 'session/request_permission', params: {sessionId, toolCall,
          options: [{kind: 'allow_once', optionId: 'once'}]}});
      } else fs.appendFileSync('received', line + '\\n');
    });
  `, "agy");
  turn.confirm = async () => { controller.abort(); return true; };
  await assert.rejects(antigravity(turn), /cancelled/);
  assert.deepEqual(readFileSync(file("received"), "utf8").trim().split("\n").map(line => JSON.parse(line)), [
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "test" } },
    { jsonrpc: "2.0", id: 20, result: { outcome: { outcome: "cancelled" } } },
  ]);
});

test("launcher exits first: bound drainage and reap its group including a TERM-ignoring writer", { timeout: 12000 }, async t => {
  const writer = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.writeFileSync('term', ''));
    setInterval(() => fs.appendFileSync('alive', '.'), 10);
    setTimeout(() => process.exit(2), 7000);
    console.log('{}');
    fs.writeSync(3, 'ready');
  `;
  const { turn, file } = fixture(t, `
    const writer = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}],
      { stdio: ['ignore', 'inherit', 'ignore', 'pipe'] });
    writer.stdio[3].once('data', () => process.exit(0));
  `);
  await assert.rejects(run("claude", [], turn, collect), /stopped/);
  assert.ok(existsSync(file("term")));
  const before = readFileSync(file("alive"), "utf8");
  await sleep(100);
  assert.equal(readFileSync(file("alive"), "utf8"), before);
});

function wire() {
  const sent: unknown[] = [], notices: unknown[] = [];
  const controller = new AbortController();
  let deliver!: (packet: unknown) => void;
  const child: Child = {
    signal: controller.signal, exited: Promise.resolve(), input() {}, onCancel() {},
    send(packet) { sent.push(packet); }, onMessage(listener) { deliver = listener; },
  };
  const peer = rpc(child, {
    notify(method, params) { notices.push({ method, params }); },
    async request(method) {
      if (method === "approve") { await tick(); return { decision: "deny" }; }
      if (method === "fail") throw new Error("private");
      throw new Unsupported();
    },
  });
  return { peer, sent, notices, deliver, controller };
}

test("RPC keeps request and response IDs independent; notifications can precede the response", async () => {
  const { peer, sent, notices, deliver } = wire();
  const reply = peer.request("start", { text: "hello" });
  deliver({ id: 1, method: "approve", params: {} });
  deliver({ method: "delta", params: { value: "early" } });
  deliver({ jsonrpc: "2.0", id: 1, result: { ok: true } });
  assert.deepEqual(await reply, { ok: true });
  assert.deepEqual(notices, [{ method: "delta", params: { value: "early" } }]);
  await tick();
  peer.notify("cancel", {});
  assert.deepEqual(sent, [
    { jsonrpc: "2.0", id: 1, method: "start", params: { text: "hello" } },
    { jsonrpc: "2.0", id: 1, result: { decision: "deny" } },
    { jsonrpc: "2.0", method: "cancel", params: {} },
  ]);
});

test("RPC errors expose only the code; unknown and failed callbacks reply neutrally", async () => {
  const { peer, sent, deliver } = wire();
  const reply = peer.request("initialize", {});
  deliver({ id: 1, error: { code: -32000, message: "private", data: "private" } });
  await assert.rejects(reply, e => e instanceof RpcError && e.code === -32000 && !e.message.includes("private"));
  deliver({ id: "remote", method: "unknown" });
  deliver({ id: 5, method: "fail" });
  await tick();
  assert.deepEqual(sent.slice(1), [
    { jsonrpc: "2.0", id: "remote", error: { code: -32601, message: "Method not found" } },
    { jsonrpc: "2.0", id: 5, error: { code: -32603, message: "Request failed" } },
  ]);
});

test("RPC rejects ambiguous envelopes, unknown/duplicate ID and unanswered calls at disconnect", async () => {
  const { peer, sent, deliver, controller } = wire();
  const reply = peer.request("start", {});
  for (const packet of [null, [], { jsonrpc: "1.0", method: "x" }, { id: 1 }, { id: 2, result: {} },
    { id: "1", result: {} }, { id: 1, method: "x", result: {} }, { id: 1, error: {} },
    { id: 1, error: { code: 1 }, result: {} }, { method: "x", id: null }, { method: "x", params: 2 }]) {
    assert.throws(() => deliver(packet), Failure);
  }
  deliver({ id: 1, method: "approve" });
  assert.throws(() => deliver({ id: 1, method: "approve" }), Failure);
  controller.abort();
  await assert.rejects(reply, /stopped/);
  await assert.rejects(peer.request("after", {}), /stopped/);
  await tick();
  assert.equal(sent.length, 1); // No late approval or request after EOF.
});
