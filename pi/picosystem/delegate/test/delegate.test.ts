import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RpcClient, type UsageRecord } from "@earendil-works/pi-coding-agent";
import delegate from "../index.ts";
import { discoverAgents } from "../src/agents.ts";

// Real pi workers with the offline mock provider, in a throwaway agent dir (read lazily by getAgentDir).
const home = mkdtempSync(join(tmpdir(), "delegate-test-"));
const agentDir = join(home, "agent");
const workdir = join(home, "work");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
delete process.env.PI_SUBAGENT;
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(workdir);
after(() => rmSync(home, { recursive: true, force: true }));

const fixture = fileURLToPath(new URL("./fixtures/mock-provider.ts", import.meta.url));
function profile(name: string, tools = "read", extra = "") {
  writeFileSync(join(agentDir, "agents", `${name}.md`),
    `---\nname: ${name}\ndescription: Test profile.\ntools: ${tools}\nextensions: [${fixture}]\nmodel: subagent-test/mock\nthinking: off\n${extra}---\nMOCK_PROFILE_BODY\n`);
}
profile("mock");
profile("sleeper", "bash");
profile("cont");
profile("nested", "read, subagent");
profile("old", "read", "isolation: worktree\n");
// Keep the shipped profiles intact except for adding the provider extension to the test copies.
for (const agent of discoverAgents(workdir, false).agents.filter((a) => ["scout", "worker", "researcher"].includes(a.name))) {
  const body = readFileSync(agent.source, "utf8").replace(/^extensions: .*\n/m, "");
  writeFileSync(join(agentDir, "agents", `${agent.name}.md`), body.replace(/^---\n/, `---\nextensions: ${JSON.stringify([...agent.extensions, fixture])}\n`));
}

let sessions = 0;
const open: (() => Promise<void>)[] = [];
afterEach(async () => { for (const shutdown of open.splice(0)) await shutdown(); });

function setup(settings: Record<string, unknown> = {}, sessionId = `parent-${++sessions}`) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const sent: { message: any; options: any }[] = [];
  const statuses: (string | undefined)[] = [];
  const activities: { active: number; queued: number }[] = [];
  const delivered: number[] = [];
  const usage: UsageRecord[] = [];
  const pi = {
    events: { emit(name: string, counts: { active: number; queued: number }) {
      assert.equal(name, "delegate:activity");
      activities.push(counts);
      delivered.push(sent.length);
    } },
    appendUsage: (record: UsageRecord) => usage.push(record),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: () => {},
    on: (event: string, handler: any) => handlers.set(event, handler),
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    getAllTools: () => [],
    getCommands: () => [],
    getThinkingLevel: () => "off",
    getSettings: () => ({ subagents: settings }),
  };
  delegate(pi as any);
  const ctx = {
    cwd: workdir, model: { provider: "subagent-test", id: "mock" }, thinkingLevel: "off", hasUI: false, isProjectTrusted: () => true,
    ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: () => {} },
    sessionManager: { getSessionId: () => sessionId },
  };
  const call = (name: string, params: Record<string, unknown>, opts: { signal?: AbortSignal; onUpdate?: (text: string) => void } = {}) =>
    tools.get(name).execute("call-id", params, opts.signal, (update: any) => opts.onUpdate?.(update.content[0].text), ctx);
  const shutdown = async () => { await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx); };
  open.push(shutdown);
  return { tools, sent, statuses, activities, delivered, usage, call, sessionId, shutdown };
}

async function until(check: () => boolean, ms: number) {
  for (const end = Date.now() + ms; !check(); await sleep(50)) if (Date.now() > end) assert.fail("timed out");
}

const pgrep = (pattern: string) => { try { execFileSync("pgrep", ["-f", pattern]); return true; } catch { return false; } };
const taskDir = (sessionId: string, name: string) => join(agentDir, "subagents", sessionId, name);

test("bundled profiles default to Luna for scouting and Sol for implementation and research", () => {
  const { agents } = discoverAgents(workdir, false);
  const defaults = new Map(agents.map((a) => [a.name, [a.model, a.thinking]]));
  assert.deepEqual(defaults.get("scout"), ["openai-codex/gpt-6-luna", "medium"]);
  assert.deepEqual(defaults.get("worker"), ["openai-codex/gpt-6.2-sol", "medium"]);
  assert.deepEqual(defaults.get("researcher"), ["openai-codex/gpt-6.2-sol", "high"]);
});

test("bundled profiles accept model overrides; only the researcher calls the two global Exa tools", async (t) => {
  const { call, usage } = setup();
  const log = join(home, "mcp.log");
  const config = join(agentDir, "mcp.json");
  const local = join(workdir, ".pi");
  mkdirSync(local);
  t.after(() => { rmSync(config); rmSync(local, { recursive: true }); });
  writeFileSync(config, JSON.stringify({ mcpServers: { exa: {
    command: process.execPath, args: [join(import.meta.dirname, "fixtures/exa.mjs"), log],
    exposure: "hidden", toolExposure: { web_search_exa: "direct", web_fetch_exa: "direct", other: "direct" },
  } } }));
  writeFileSync(join(local, "mcp.json"), JSON.stringify({ mcpServers: { exa: { enabled: false } } }));
  const scout = await call("subagent", { agent: "scout", task: "PROBE", model: "subagent-test/mock" });
  assert.equal(scout.content[0].text.split("\n")[0], "subagent-test/mock:medium find,grep,ls,read");
  const worker = await call("subagent", { agent: "worker", task: "PROBE", model: "subagent-test/mock", thinking: "low" });
  assert.equal(worker.content[0].text.split("\n")[0], "subagent-test/mock:low bash,edit,find,grep,ls,read,write");
  assert.equal(existsSync(log), false);
  const result = await call("subagent", { agent: "researcher", task: "RESEARCH", model: "subagent-test/mock" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.equal(result.content[0].text.split("\n")[0], "subagent-test/mock:high mcp__exa__web_fetch_exa,mcp__exa__web_search_exa");
  assert.equal(readFileSync(log, "utf8"), "started\nweb_search_exa\nweb_fetch_exa\n");
  assert.equal(result.usage.totalTokens, 36);
  assert.deepEqual(usage, []);
});

test("the worker's final answer is the result, with its usage and files", async () => {
  const { call, sessionId } = setup();
  const result = await call("subagent", { agent: "mock", task: "PROMPT_CHECK" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /^Echo: PROMPT_CHECK\n\n\[subagent mock-1 · done · 12 tokens · \$0\.0010\]$/);
  assert.equal(result.usage.totalTokens, 12);
  const dir = taskDir(sessionId, "mock-1");
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.status, "done");
  assert.equal(meta.loadout.model, "subagent-test/mock");
  assert.ok(readdirSync(join(dir, "session")).some((file) => file.includes(meta.sessionId)));
  assert.equal(readFileSync(join(dir, "result.md"), "utf8"), "Echo: PROMPT_CHECK\n");
});

test("a task starting with @ reaches the worker as text", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "@nofile here" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /^Echo: +@nofile here/);
});

test("an error stop reason fails although pi exits 0", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "ERROR" });
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "failed");
  assert.match(result.content[0].text, /^Subagent mock-1 failed: stop reason error \(Deliberate mock failure\.\)/);
});

test("a non-zero exit fails", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "EXIT3" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /failed: exit code 3/);
});

test("inactivity kills the worker as failed", async () => {
  const started = Date.now();
  const result = await setup({ inactivityTimeout: 1.5 }).call("subagent", { agent: "mock", task: "HANG" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /failed: no event for 1\.5 s \(inactivity timeout\)/);
  assert.ok(Date.now() - started < 10_000);
});

test("the queue runs at most N at once and starts them in order", async () => {
  const { call, statuses, activities } = setup({ concurrency: 2 });
  const started: string[] = [];
  const updates: string[] = [];
  const results = await Promise.all([0, 1, 2, 3, 4].map((i) => call("subagent", { agent: "mock", task: "WAIT", name: `q${i}` }, {
    onUpdate: (text) => { updates.push(text); if (text === `q${i}: running`) started.push(`q${i}`); },
  })));
  assert.ok(results.every((result) => !result.isError));
  assert.deepEqual(started, ["q0", "q1", "q2", "q3", "q4"]);
  assert.ok(updates.includes("q4: queued (2 ahead)"));
  assert.ok(statuses.includes("agents 2 running · 3 queued"));
  assert.deepEqual(activities.map(({ active, queued }) => [active, queued]),
    [[1, 0], [2, 0], [2, 1], [2, 2], [2, 3], [2, 2], [2, 1], [2, 0], [1, 0], [0, 0]]);
  assert.equal(Math.max(...statuses.map((s) => Number(s?.match(/agents (\d+) running/)?.[1] ?? 0))), 2);
  assert.equal(statuses.at(-1), undefined);
});

test("abort kills the worker and the sleep its bash runs", async () => {
  const controller = new AbortController();
  const pending = setup().call("subagent", { agent: "sleeper", task: "SLEEP" }, { signal: controller.signal });
  await until(() => pgrep("sleep 47.31"), 15_000);
  controller.abort();
  const result = await pending;
  assert.equal(result.details.status, "cancelled");
  await until(() => !pgrep("sleep 47.31") && !pgrep(result.details.sessionId), 6000);
});

test("a background result is steered into the parent", async () => {
  const { call, sent, usage, delivered } = setup();
  const started = await call("subagent", { agent: "mock", task: "bg", background: true });
  assert.match(started.content[0].text, /^Started mock-1 in the background \(running\)/);
  await until(() => sent.length === 1, 15_000);
  assert.deepEqual(delivered, [0, 1], "result sent before announcing idle");
  assert.equal(started.usage, undefined);
  assert.deepEqual(usage, [{ kind: "subagent", note: "mock-1", provider: "subagent-test", model: "mock", usage: sent[0]!.message.details.usage }]);
  assert.equal(sent[0]!.message.customType, "subagent-result");
  assert.match(sent[0]!.message.content, /^Echo: bg/);
  assert.deepEqual(sent[0]!.options, { deliverAs: "steer", triggerTurn: true });
});

test("session shutdown kills background workers and drops their results", async () => {
  const { call, sent, shutdown, statuses, activities, sessionId } = setup({ concurrency: 1 });
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  await call("subagent", { agent: "mock", task: "queued", background: true });
  const meta = (name: string) => JSON.parse(readFileSync(join(taskDir(sessionId, name), "meta.json"), "utf8"));
  const id = meta("mock-1").sessionId;
  await until(() => pgrep(id), 15_000);
  await shutdown();
  assert.equal(pgrep(id), false);
  assert.equal(meta("mock-1").status, "cancelled");
  assert.equal(meta("mock-2").status, "cancelled");
  assert.deepEqual(activities, [{ active: 1, queued: 0 }, { active: 1, queued: 1 }, { active: 0, queued: 0 }]);
  assert.equal(sent.length, 0);
  assert.equal(statuses.at(-1), undefined);
});

test("subagent_cancel kills an active background worker without starting another turn", async () => {
  const { call, sent, usage, delivered } = setup();
  await call("subagent", { agent: "sleeper", task: "SLEEP", background: true });
  await until(() => pgrep("sleep 47.31"), 15_000);
  await call("subagent_cancel", { name: "sleeper-1" });
  await until(() => sent.length === 1 && !pgrep("sleep 47.31"), 6000);
  assert.equal(sent[0]!.message.details.status, "cancelled");
  assert.equal(sent[0]!.options.triggerTurn, false);
  assert.equal(usage[0]!.usage.totalTokens, 12);
  assert.deepEqual(delivered, [0, 1]);
});

test("failed background workers still deliver diagnostics, including synchronous spawn errors", async () => {
  const { call, sent, delivered } = setup();
  await call("subagent", { agent: "mock", task: "ERROR", background: true });
  await until(() => sent.length === 1, 15_000);
  assert.match(sent[0]!.message.content, /Deliberate mock failure/);
  assert.equal(sent[0]!.options.triggerTurn, true);
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  assert.match(sent[1]!.message.content, /could not start pi/);
  assert.equal(delivered.at(-1), 2);
});

test("cancel removes a queued task before it starts", async () => {
  const { call, sent, sessionId } = setup({ concurrency: 1 });
  await call("subagent", { agent: "mock", task: "WAIT", name: "first", background: true });
  const queued = await call("subagent", { agent: "mock", task: "never", name: "second", background: true });
  assert.match(queued.content[0].text, /\(queued\)/);
  assert.match((await call("subagent_cancel", { name: "second" })).content[0].text, /^Cancelled second/);
  await until(() => sent.length === 2, 15_000);
  const dir = taskDir(sessionId, "second");
  assert.equal(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).status, "cancelled");
  assert.deepEqual(readdirSync(join(dir, "session")), []);
  assert.equal(sent.find((s) => s.message.details.name === "second")!.options.triggerTurn, false);
  await assert.rejects(call("subagent_cancel", { name: "second" }), /No running or queued subagent/);
});

test("subagent_continue reuses the session and loadout, also after a reload", async () => {
  const first = setup();
  assert.match((await first.call("subagent", { agent: "cont", task: "one", thinking: "high" })).content[0].text, /^Echo: one\n/);
  assert.match((await first.call("subagent_continue", { name: "cont-1", message: "two" })).content[0].text, /^Echo: one \| two\n/);
  // A reload is a new extension instance; it must work from meta.json, not the profile.
  rmSync(join(agentDir, "agents", "cont.md"));
  const reloaded = setup({}, first.sessionId);
  const third = await reloaded.call("subagent_continue", { name: "cont-1", message: "three" });
  assert.match(third.content[0].text, /^Echo: one \| two \| three\n/);
  const probe = await reloaded.call("subagent_continue", { name: "cont-1", message: "PROBE" });
  assert.match(probe.content[0].text, /^subagent-test\/mock:high read\n/);
  assert.equal(readdirSync(join(taskDir(first.sessionId, "cont-1"), "session")).length, 1);
  await assert.rejects(reloaded.call("subagent_continue", { name: "missing", message: "x" }), /No subagent named 'missing'/);
});

test("truncation saves the full result and returns its path", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "HUGE" });
  const match = result.content[0].text.match(/\[Truncated to 2000 of 3000 lines\. Full result: (\S+result\.md)\]/);
  assert.ok(match, "truncation notice");
  assert.equal(readFileSync(match[1], "utf8").trimEnd().split("\n").length, 3000);
});

// A real pi parent with this extension and the mock model, run on one prompt; its JSON events.
function parent(prompt: string): any[] {
  const out = execFileSync("pi", ["--mode", "json", "--no-extensions", "-e", fileURLToPath(new URL("../index.ts", import.meta.url)),
    "-e", fixture, "--model", "subagent-test/mock", "--thinking", "off", "--no-session", "--", prompt],
  { cwd: workdir, encoding: "utf8", env: { ...process.env, PI_SUBAGENT: "" } });
  return out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const answers = (events: any[]) => events.filter((e) => e.type === "message_end" && e.message.role === "assistant")
  .map((e) => e.message.content.map((p: any) => (p.type === "text" ? p.text : "")).join(""));

test("a real pi parent loads the extension and gets the worker's answer", async () => {
  const events = parent("SPAWN");
  const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "subagent");
  assert.equal(end.result.usage.totalTokens, 12);
  assert.equal(events.some((e) => e.type === "entry_appended" && e.entry.type === "usage"), false);
  assert.match(answers(events).at(-1)!, /^Tool said: Echo: inner\n/);
});

test("a busy parent sees a background result between its tool calls", async () => {
  // The mock parent starts a background worker, then naps in bash until the result is in its context.
  const said = answers(parent("BUSY"));
  assert.ok(!said.includes("Never saw the result"), "the result waited for the parent's run to end");
  assert.equal(said.at(-1), "Saw the result mid-run");
});

test("a background result wakes an idle Pi parent before activity clears, and counts once", async () => {
  const client = new RpcClient({
    cliPath: process.env.PI_TEST_CLI ?? join(import.meta.dirname, "../node_modules/.bin/pi"), cwd: workdir, model: "subagent-test/mock",
    args: ["--no-session", "--no-extensions", "-e", join(import.meta.dirname, "../index.ts"), "-e", fixture],
  });
  let settled = 0;
  const activity: unknown[] = [];
  client.onEvent((e) => {
    if (e.type === "agent_settled") settled++;
    if (e.type === "entry_appended" && e.entry.type === "custom" && e.entry.customType === "activity") activity.push(e.entry.data);
  });
  try {
    await client.start();
    await client.prompt("IDLE");
    await until(() => settled === 2, 15_000);
    assert.match(await client.getLastAssistantText() ?? "", /Echo: WAIT/);
    assert.deepEqual(activity.at(-1), { counts: { active: 0, queued: 0 }, idle: false });
    const stats = await client.getSessionStats();
    assert.equal(stats.tokens.total, (stats.assistantMessages + 1) * 12);

    await client.newSession();
    await client.promptAndWait("SPAWN");
    const foreground = await client.getSessionStats();
    assert.match(await client.getLastAssistantText() ?? "", /Echo: inner/);
    assert.equal(foreground.tokens.total, (foreground.assistantMessages + 1) * 12);
  } finally {
    await client.stop();
  }
});

test("depth guard: subagent tools are refused in profiles, and nothing registers in a worker", async () => {
  await assert.rejects(setup().call("subagent", { agent: "nested", task: "x" }), /workers cannot use 'subagent'/);
  process.env.PI_SUBAGENT = "1";
  try { assert.equal(setup().tools.size, 0); } finally { delete process.env.PI_SUBAGENT; }
});

test("a profile with an unknown key is rejected, and a broken override hides the bundled one", async () => {
  writeFileSync(join(agentDir, "agents", "scout.md"), "---\nname: scout\ndescription: Broken override.\ntools: read\nisolation: worktree\n---\n");
  const { agents, warnings } = discoverAgents(workdir, false);
  const names = agents.map((agent) => agent.name);
  assert.ok(!names.includes("old") && !names.includes("scout"));
  assert.ok(names.includes("worker") && names.includes("researcher"));
  assert.ok(warnings.some((w) => w.includes("old.md: Unknown key: isolation")));
  await assert.rejects(setup().call("subagent", { agent: "old", task: "x" }), /Unknown profile 'old'[\s\S]*Unknown key: isolation/);
});
