import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkerLease } from "../../workers.ts";
import { Runner, type Outcome } from "../src/run.ts";

const owner = { assignment: "a1", revision: 3 };

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<boolean>(done => { resolve = () => done(true); });
  return { promise, resolve };
}

async function until(check: () => boolean) {
  for (const end = Date.now() + 5000; !check(); await sleep(10)) if (Date.now() > end) assert.fail("timed out");
}

function setup(t: TestContext, concurrency = 1) {
  const root = mkdtempSync(join(tmpdir(), "pi-worker-"));
  const cli = join(root, "cli.js");
  const previous = { script: process.argv[1], env: process.env };
  const env = { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" };
  process.env = { ...env, NODE_OPTIONS: "--require=/missing-preload.js", PI_THREADS_TOKEN: "private" };
  process.argv[1] = join(root, "pi");
  symlinkSync(cli, process.argv[1]);
  writeFileSync(cli, `
    const fs = require('node:fs');
    const name = process.argv.at(-1);
    const answer = name === "long" ? "L".repeat(60000) : "response:" + name;
    process.on('SIGTERM', () => { fs.writeFileSync(name + '.stopped', 'term'); process.exit(0); });
    fs.writeFileSync(name + '.started', String(process.pid));
    if (process.env.NODE_OPTIONS || process.env.PI_THREADS_TOKEN || process.execArgv.length) throw Error('leaked launch flags');
    if (name === "flush") {
      const child = require('node:child_process').spawn('/bin/bash',
        ['-c', 'printf x > >(sleep 0.05; cat)'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', data => fs.appendFileSync('flushed', data));
    }
    if (name === "linger" || name === "freeze") {
      const child = require('node:child_process').spawn('/bin/sh',
        ['-c', 'echo $$ > ' + name + '.group; (sleep 1 && echo leaked > ' + name + '.leaked) </dev/null >/dev/null 2>&1 &'],
        { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (name === "freeze") process.kill(process.pid, "SIGSTOP");
    }
    if (name.startsWith('wait')) {
      setTimeout(() => process.exit(2), 10000);
    } else {
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } }));
      console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
    }
  `);
  const activity: number[][] = [];
  const runner = new Runner(join(root, "tasks"), concurrency, 5000, (...counts) => activity.push(counts));
  t.after(async () => {
    await runner.dispose();
    process.env = previous.env;
    process.argv[1] = previous.script;
    rmSync(root, { recursive: true, force: true });
  });
  const loadout = { agent: "mock", model: "mock/test", thinking: "off", cwd: root, systemPrompt: "", skills: [], tools: [], extensions: [], approveProject: false };
  function start(name: string, options: Partial<WorkerLease> = {}, signal?: AbortSignal, cwd = root) {
    const calls: [string, string][] = [];
    const lease: WorkerLease = {
      id: name, signal: new AbortController().signal, admit: () => true, async started() {}, ...options,
      async finish(status, text) { calls.push([status, text]); return await options.finish?.(status, text) ?? true; },
    };
    const task = runner.create(name, { ...loadout, cwd }, owner);
    const done = new Promise<Outcome>((onFinish) => runner.start(task, name, { signal, lease, onFinish }));
    return { task, done, calls };
  }
  const started = (name: string) => existsSync(join(root, `${name}.started`));
  return { runner, start, started, activity, root, cli, env };
}

test("a pending reservation holds its name through queue transfer and honours both cancels", async t => {
  const { start, runner, started } = setup(t);
  const { task, done } = start("reserved");
  await done;
  for (const manual of [true, false]) {
    const tool = new AbortController();
    const lease = {
      id: "continuation", signal: new AbortController().signal, admit: () => true,
      async started() {}, async finish() { return true; },
    };
    const pending = runner.reserve(task, { owner, enqueue: async () => lease, pending: () => false }, {
      name: task.name, agent: "mock", sessionId: task.meta.sessionId, cwd: task.meta.loadout.cwd, writable: true, background: true,
    }, tool.signal);
    await Promise.resolve(); // exact handoff between reservation and start
    assert.throws(() => runner.load(task.name), /reservation/);
    if (manual) assert.ok(runner.cancel(task.name));
    else tool.abort();
    const granted = await pending;
    const result = await new Promise<Outcome>(onFinish => runner.start(task, "unexpected", { lease: granted, background: true, onFinish }));
    assert.equal(result.details.status, "cancelled");
    assert.equal(started("unexpected"), false);
    assert.equal(runner.load(task.name), task);
  }
});

test("shutdown waits for a granted reservation to transfer and finalize without launch", async t => {
  const { start, runner, started } = setup(t);
  const { task, done } = start("shutdown");
  await done;
  const gate = barrier();
  const pending = runner.reserve(task, {
    owner, pending: () => false, enqueue: async () => ({
      id: "acquired", signal: new AbortController().signal, admit: () => true,
      async started() {}, async finish() { return gate.promise; },
    }),
  }, { name: task.name, agent: "mock", sessionId: task.meta.sessionId, cwd: task.meta.loadout.cwd, writable: true, background: true });
  let closed = false;
  const closing = runner.dispose().then(() => { closed = true; });
  const lease = await pending;
  const outcome = new Promise<Outcome>(onFinish => runner.start(task, "unwanted", { lease, onFinish }));
  try {
    await sleep(20);
    assert.equal(closed, false);
  } finally { gate.resolve(); }
  await closing;
  assert.equal((await outcome).details.status, "cancelled");
  assert.equal(started("unwanted"), false);
});

test("a case alias cannot acquire a second task handle on a case-insensitive volume", async t => {
  const { start, runner } = setup(t);
  const { task, done } = start("Case");
  await done;
  const alias = join(runner.root, "case");
  if (!existsSync(alias)) symlinkSync(task.dir, alias);
  assert.throws(() => runner.load("case"), /name/i);
});

test("a deferred head retains FIFO order and the exact leased answer precedes idle and reuse", async (t) => {
  const { runner, start, activity, root } = setup(t);
  const reloaded = new Runner(runner.root, 1, 5000, () => {});
  t.after(() => reloaded.dispose());
  const gate = barrier();
  let attempts = 0;
  const pids: number[] = [];
  const first = start("first", { admit: () => ++attempts > 1, async started(pid) { pids.push(pid); }, finish: () => gate.promise });
  const second = start("second", { async started(pid) { pids.push(pid); } });
  try {
    assert.equal(attempts, 1);
    assert.deepEqual(activity.at(-1), [0, 2, 2]);
    assert.throws(() => reloaded.load("first"), /Unverified worker/);
    await until(() => first.calls.length > 0);
    assert.throws(() => runner.load("first"), /still running/);
    assert.throws(() => reloaded.load("first"), /Unverified worker/);
    assert.equal((await second.done).ok, true);
    assert.deepEqual(pids, ["first", "second"].map(name => Number(readFileSync(join(root, `${name}.started`), "utf8"))));
    assert.deepEqual(activity.at(-1), [1, 0, 1]);
    assert.ok(activity.every(([active, queued, managed]) => active + queued === managed && managed > 0));
  } finally { gate.resolve(); }
  const result = await first.done;
  assert.ok(result.ok, result.text);
  assert.deepEqual(first.calls, [["done", result.text]]);
  assert.deepEqual(reloaded.load("first").meta.owner, owner);
  assert.deepEqual(activity.at(-1), [0, 0, 0]);
});

test("registration failure cannot run the CLI; admission and spawn errors finalize once", async (t) => {
  const { start, started, cli, root } = setup(t);
  const refused = start("refused", { async started() {
    // Give an ungated Node ample time to enter the script before registration fails.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    throw new Error("registration denied");
  } });
  const denied = start("denied", { admit() { throw new Error("admission denied"); } });
  for (const job of [refused, denied]) {
    const result = await job.done;
    assert.deepEqual(job.calls, [["failed", result.text]]);
    assert.match(result.text, /denied/);
    assert.equal(started(job.task.name), false);
  }
  process.argv[1] = import.meta.filename;
  const invalid = start("invalid");
  assert.match((await invalid.done).text, /standalone Node Pi CLI/);
  assert.equal(invalid.calls.length, 1);
  process.argv[1] = cli;
  const missing = start("missing", {}, undefined, join(root, "absent"));
  assert.match((await missing.done).text, /ENOENT/);
  assert.equal(missing.calls.length, 1);
});

test("PID registration keeps the same CLI gated and cancellation never opens it", async t => {
  const { start, started, runner } = setup(t);
  for (const name of ["delayed", "withdrawn"]) {
    const gate = barrier();
    const pids: number[] = [];
    const job = start(name, { async started(pid) { pids.push(pid); await gate.promise; } });
    await sleep(200);
    assert.equal(started(name), false);
    if (name === "withdrawn") assert.ok(runner.cancel(name));
    gate.resolve();
    const result = await job.done;
    assert.equal(result.ok, name === "delayed");
    assert.equal(started(name), result.ok);
    assert.equal(pids.length, 1);
  }
});

test("shared abort cancels the whole queue without admitting another worker", async (t) => {
  const { start, activity } = setup(t);
  const group = new AbortController();
  let attempts = 0;
  const batch = Array.from({ length: 16 }, (_, i) => start(`queued-${i}`, { admit() { attempts++; return false; } }, group.signal));
  group.abort();
  for (const job of batch) assert.deepEqual(job.calls, [["cancelled", (await job.done).text]]);
  assert.equal(attempts, 1);
  assert.deepEqual(activity.at(-1), [0, 0, 0]);
});

test("a lease abort after retry unblocks ordinary work without counting it as managed", async (t) => {
  const { runner, activity, start, cli, env } = setup(t);
  process.argv[1] = cli;
  process.env = env;
  const controller = new AbortController();
  let attempts = 0;
  const head = start("head", { signal: controller.signal, admit() { attempts++; return false; } });
  const ordinary = runner.create("ordinary", head.task.meta.loadout);
  const done = new Promise<Outcome>(onFinish => runner.start(ordinary, "ordinary", { onFinish }));
  await until(() => attempts === 2);
  assert.deepEqual(activity.at(-1), [0, 2, 1]);
  controller.abort();
  assert.equal((await head.done).details.status, "cancelled");
  assert.deepEqual(activity.at(-1), [1, 0, 0]);
  assert.ok((await done).ok);
});

test("both abort sources stop running work; dispose waits for queued and live finalizers", async (t) => {
  const { runner, start, started } = setup(t, 2);
  const tool = new AbortController();
  const lease = new AbortController();
  const first = start("wait1", {}, tool.signal);
  const second = start("wait2", { signal: lease.signal });
  await until(() => started("wait1") && started("wait2"));
  tool.abort();
  lease.abort();
  for (const job of [first, second]) assert.equal((await job.done).details.status, "cancelled");
  const gate = barrier();
  const live = start("wait3", { finish: () => gate.promise });
  const queued = start("queued", { admit: () => false, finish: () => gate.promise });
  const closing = runner.dispose();
  let closed = false;
  void closing.then(() => { closed = true; });
  try {
    assert.equal(runner.dispose(), closing);
    await until(() => live.calls.length > 0 && queued.calls.length > 0);
    assert.equal(closed, false);
  } finally { gate.resolve(); }
  await closing;
  for (const job of [live, queued]) {
    assert.equal(job.task.meta.status, "cancelled");
    assert.deepEqual(job.calls, [["cancelled", (await job.done).text]]);
  }
});

test("a discarded lease cannot expose the worker's text as a foreground result", async t => {
  const { start } = setup(t);
  const job = start("abandoned", { async finish() { return false; } });
  const result = await job.done;
  assert.match(job.calls[0][1], /response:abandoned/);
  assert.match(result.text, /discarded/);
  assert.doesNotMatch(JSON.stringify(result), /response:abandoned/);
  assert.equal(result.ok, false);
});

test("continuing a worker cannot overwrite an earlier full-result link", async t => {
  const { runner, start } = setup(t);
  const job = start("long");
  const first = await job.done;
  const link = first.details.resultFile as string;
  assert.ok(first.text.includes(link));
  const second = await new Promise<Outcome>(onFinish => runner.start(job.task, "short", {
    onFinish, lease: { id: "next", signal: new AbortController().signal, admit: () => true, async started() {}, async finish() { return true; } },
  }));
  assert.match(second.text, /response:short/);
  assert.equal(readFileSync(link, "utf8").trim(), "L".repeat(60000));
});

test("terminal metadata failure cannot contradict an acknowledged answer", async t => {
  const { start } = setup(t);
  const job = start("complete", { async finish() {
    mkdirSync(join(job.task.dir, "meta.json.tmp"));
    return true;
  } });
  const result = await job.done;
  assert.equal(result.ok, true);
  assert.deepEqual(job.calls, [["done", result.text]]);
  assert.equal(job.task.meta.status, "done");
  assert.equal(readFileSync(join(job.task.dir, "result.md"), "utf8").trim(), "response:complete");
  assert.match(readFileSync(join(job.task.dir, "stderr.log"), "utf8"), /could not save worker status/i);
});

test("a failed ledger write replaces success in the tool result, metadata and result file", async (t) => {
  const { start } = setup(t);
  const job = start("answer", { async finish() { throw new Error("ledger busy"); } });
  const result = await job.done;
  assert.equal(job.calls.length, 1);
  assert.equal(job.calls[0][0], "done");
  assert.equal(result.ok, false);
  assert.equal(result.details.status, "failed");
  assert.match(result.text, /ledger busy/);
  assert.match(readFileSync(join(job.task.dir, "result.md"), "utf8"), /ledger busy/);
  assert.equal(JSON.parse(readFileSync(join(job.task.dir, "meta.json"), "utf8")).status, "failed");
});

test("Bash process substitutions can flush after shell exit", async t => {
  const { start, root } = setup(t);
  const { done } = start("flush");
  assert.ok((await done).ok);
  assert.equal(readFileSync(join(root, "flushed"), "utf8"), "x");
});

test("a background writer cannot outlive its shell or race group registration", async t => {
  const { root, start, started, runner } = setup(t, 2);
  const linger = start("linger");
  const freeze = start("freeze");
  await until(() => started("freeze"));
  assert.ok(runner.cancel("freeze"));
  await Promise.all([linger.done, freeze.done]);
  assert.ok(existsSync(join(root, "linger.group")));
  for (const name of ["linger", "freeze"]) {
    assert.equal(existsSync(join(root, `${name}.leaked`)), false, name);
  }
});

test("guard blocks before go and signals Pi after parent SIGKILL", async (t) => {
  const { root, cli, env, started } = setup(t);
  const guard = new URL("../src/guard.mjs?parent=", import.meta.url).href;
  const parent = spawn(process.execPath, ["-e", `
    const child = require('node:child_process').spawn(process.execPath,
      ['--import', ${JSON.stringify(guard)} + process.pid, ${JSON.stringify(cli)}, 'wait'],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    process.stdin.once('data', () => child.stdio[3].write('\\x01'));
  `], { cwd: root, env });
  t.after(() => { parent.kill("SIGKILL"); });
  await sleep(200);
  assert.equal(started("wait"), false);
  parent.stdin.write("go");
  await until(() => started("wait"));
  const exit = once(parent, "exit");
  parent.kill("SIGKILL");
  await exit;
  await until(() => existsSync(join(root, "wait.stopped")));
});
