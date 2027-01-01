import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const installed = { skip: !process.env.PI_SDK, timeout: 15_000 };

async function session(t: TestContext, withHarness = false) {
  const { RpcClient } = await import(process.env.PI_SDK!);
  const cwd = mkdtempSync(join(tmpdir(), "jobs-rpc-"));
  const trace = join(cwd, "trace");
  const observer = fileURLToPath(new URL("./fixtures/observer.ts", import.meta.url));
  mkdirSync(join(cwd, "agent"));
  writeFileSync(join(cwd, "agent/settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 8 } }));
  const client = new RpcClient({
    cwd, cliPath: process.env.PI_TEST_CLI ?? fileURLToPath(new URL("cli.js", process.env.PI_SDK)),
    env: { HOME: cwd, PI_OFFLINE: "1", PI_SUBAGENT: "" },
    args: ["--offline", "--no-approve", "--no-mcp", "--no-session", "--agent-dir", join(cwd, "agent"),
      "-e", fileURLToPath(new URL("../../delegate/test/fixtures/mock-provider.ts", import.meta.url)),
      ...(withHarness ? ["-e", fileURLToPath(new URL("../../harness/index.ts", import.meta.url))] : []),
      "-e", observer, "-e", fileURLToPath(new URL("../index.ts", import.meta.url)), "--model", "subagent-test/mock"],
  });
  t.after(async () => {
    await client.stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  const paused = new Promise<void>(resolve => client.onEvent((event: any) => {
    if (event.method === "notify" && event.message === "observer paused") resolve();
  }));
  const drained = new Promise<void>(resolve => client.onEvent((event: any) => {
    if (event.method === "setStatus" && event.statusKey === "jobs" && !event.statusText) resolve();
  }));
  await client.start();
  await client.promptAndWait("JOB");
  const log = /Started job smoke\. Log: (.+)\. The result/.exec(await client.getLastAssistantText())?.[1];
  assert.ok(log && existsSync(log));
  return {
    client, trace, log, drained, paused,
    release: () => writeFileSync(join(cwd, "job-release"), ""),
    resume: () => writeFileSync(join(cwd, "observer-release"), ""),
  };
}

test("RPC cannot select a native agent and strand automatic job delivery", installed, async t => {
  const { client, release } = await session(t, true);
  assert.ok((await client.getCommands()).some((c: any) => c.name === "harness"));
  assert.ok(!(await client.getAvailableModels()).some((m: any) => m.provider === "harness"));
  await assert.rejects(client.setModel("harness", "codex"), /Model not found/);
  assert.equal((await client.getState()).model.provider, "subagent-test");
  const settled = client.waitForIdle(5000);
  release();
  await settled;
  assert.match(await client.getLastAssistantText(), /job output/);
});

test("Esc after completion keeps the result exactly once without restarting", installed, async t => {
  const { client, trace, drained, release } = await session(t);
  await client.prompt("HANG");
  release();
  await drained;
  // TUI Esc clears steering before aborting; RPC abort alone does not.
  await client.clearQueue();
  await client.abort();
  assert.equal(readFileSync(trace, "utf8"), "start\nstart\n");
  const results = (await client.getMessages()).filter((m: any) => m.customType === "job-result");
  assert.equal(results.length, 1);
  assert.match(results[0].content, /job output/);
  await client.promptAndWait("next");
  assert.equal((await client.getLastAssistantText()).match(/job output/g)?.length, 1);
});

test("Esc during prompt preparation cannot discard a completed result", installed, async t => {
  const { client, release, drained, paused, resume } = await session(t);
  const prompt = client.prompt("PREPARE");
  await paused;
  release();
  await drained;
  await client.clearQueue();
  const abort = client.abort();
  resume();
  await Promise.all([prompt, abort]);
  const results = (await client.getMessages()).filter((m: any) => m.customType === "job-result");
  assert.equal(results.length, 1);
  assert.match(results[0].content, /job output/);
});

test("a busy parent processes a result even when its response has no tool calls", installed, async t => {
  const { client, release, drained, paused, resume } = await session(t);
  const settled = client.waitForIdle(5000);
  const prompt = client.prompt("BUSY_JOB");
  await paused;
  release();
  await drained;
  resume();
  await Promise.all([prompt, settled]);
  assert.match(await client.getLastAssistantText(), /job output/);
});

test("a job finishing during a slow settlement starts one new turn", installed, async t => {
  const { client, trace, release, drained, paused, resume } = await session(t);
  const prompt = client.prompt("SETTLING");
  await paused;
  release();
  await drained;
  const answered = new Promise<void>(resolve => client.onEvent((event: any) => {
    if (event.type === "agent_start") resolve();
  }));
  resume();
  await Promise.all([prompt, answered]);
  await client.waitForIdle(5000);
  assert.match(await client.getLastAssistantText(), /job output/);
  assert.equal(readFileSync(trace, "utf8"), "start\nstart\nstart\n");
});

for (const reason of ["ERROR", "TRUNCATED"]) {
  test(`a job finishing during settlement after ${reason} persists without restarting`, installed, async t => {
    const { client, trace, release, drained, paused, resume } = await session(t);
    const prompt = client.promptAndWait(reason);
    await paused;
    const before = readFileSync(trace, "utf8");
    release();
    await drained;
    resume();
    await prompt;
    const results = (await client.getMessages()).filter((m: any) => m.customType === "job-result");
    assert.equal(results.length, 1);
    assert.equal(readFileSync(trace, "utf8"), before);
    await client.promptAndWait("next");
    assert.equal((await client.getLastAssistantText()).match(/job output/g)?.length, 1);
  });
}

test("manual compaction hands off a completion to one new turn", installed, async t => {
  const { client, trace, release, drained, paused, resume } = await session(t);
  const compact = client.compact();
  await paused;
  release();
  await drained;
  const settled = client.waitForIdle(5000);
  resume();
  await Promise.all([compact, settled]);
  assert.equal(readFileSync(trace, "utf8"), "start\nstart\n");
  assert.match(await client.getLastAssistantText(), /job output/);
});

test("replacement cannot restart the outgoing session during slow teardown", installed, async t => {
  const { client, trace, log, release, drained, paused, resume } = await session(t);
  const replacement = client.newSession();
  await paused;
  await client.followUp("queued");
  release();
  await drained;
  resume();
  await replacement;
  assert.equal(readFileSync(trace, "utf8"), "start\nshutdown\n");
  assert.equal(existsSync(log), false);
  assert.deepEqual(await client.getMessages(), []);
});

test("SIGTERM cannot turn a killed shell into another model request", installed, async t => {
  const { client, trace, log } = await session(t);
  await client.stop();
  assert.equal(readFileSync(trace, "utf8"), "start\nshutdown\n");
  assert.equal(existsSync(log), false);
});
