import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RpcClient, type UsageRecord } from "@earendil-works/pi-coding-agent";
import type { WorkerLink } from "../../workers.ts";
import delegate from "../index.ts";
import { discoverAgents, parseAgent } from "../src/agents.ts";

// Real pi workers with the offline mock provider, in a throwaway agent dir (read lazily by getAgentDir).
const home = mkdtempSync(join(tmpdir(), "delegate-test-"));
const agentDir = join(home, "agent");
const workdir = join(home, "work");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
delete process.env.PI_SUBAGENT;
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(join(agentDir, "prompts"));
writeFileSync(join(agentDir, "prompts", "again.md"), "EXPANDED");
mkdirSync(workdir);
after(() => rmSync(home, { recursive: true, force: true }));

const fixture = fileURLToPath(new URL("./fixtures/mock-provider.ts", import.meta.url));
function profile(name: string, tools = "read", extra = "") {
  writeFileSync(join(agentDir, "agents", `${name}.md`),
    `---\nname: ${name}\ndescription: Test profile.\ntools: ${tools}\nextensions: [${fixture}]\n${extra}---\nMOCK_PROFILE_BODY\n`);
}
profile("mock");
profile("sleeper", "bash");
profile("cont");
profile("nested", "read, subagent");
profile("old", "read", "isolation: worktree\n");
// Keep the shipped profiles intact except for adding the provider extension to the test copies.
for (const agent of discoverAgents(workdir, false).agents.filter((a) => ["readonly", "workspace", "web"].includes(a.name))) {
  const body = readFileSync(agent.source, "utf8").replace(/^extensions: .*\n/m, "");
  writeFileSync(join(agentDir, "agents", `${agent.name}.md`), body.replace(/^---\n/, `---\nextensions: ${JSON.stringify([...agent.extensions, fixture])}\n`));
}

let sessions = 0;
const open: (() => Promise<void>)[] = [];
afterEach(async () => { for (const shutdown of open.splice(0)) await shutdown(); });

function setup(settings: Record<string, unknown> = {}, sessionId = `parent-${++sessions}`, trusted = true) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const sent: { message: any; options: any }[] = [];
  const notifications: string[] = [];
  const commands = new Map<string, any>();
  const statuses: (string | undefined)[] = [];
  const activities: { active: number; queued: number }[] = [];
  const delivered: number[] = [];
  const usage: UsageRecord[] = [];
  let link!: WorkerLink;
  const pi = {
    events: { emit(name: string, counts: { active: number; queued: number }) {
      if (name === "delegate:connect") { link = counts as unknown as WorkerLink; return; }
      assert.equal(name, "delegate:activity");
      activities.push(counts);
      delivered.push(sent.length);
    } },
    appendUsage: (record: UsageRecord) => usage.push(record),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    getAllTools: () => [],
    getCommands: () => [],
    getSettings: () => ({ subagents: settings }),
  };
  delegate(pi as any);
  const ctx = {
    cwd: workdir, hasUI: false, isProjectTrusted: () => trusted, hasPendingMessages: () => false,
    modelRegistry: { find: (provider: string, id: string) =>
      provider === "subagent-test" && ["mock", "second", "nested/id", "gone"].includes(id) ? { provider, id, reasoning: true } : undefined },
    ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: (message: string) => notifications.push(message) },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => [] },
  };
  handlers.get("session_start")?.({ type: "session_start" }, ctx);
  const list = async () => {
    await commands.get("subagents").handler("", ctx);
    return notifications.at(-1)!;
  };
  const call = (name: string, params: Record<string, unknown>, opts: { signal?: AbortSignal; onUpdate?: (text: string) => void } = {}) =>
    tools.get(name).execute("call-id", name === "subagent" ? { model: "subagent-test/mock", thinking: "off", ...params } : params, opts.signal, (update: any) => opts.onUpdate?.(update.content[0].text), ctx);
  const shutdown = async () => { await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx); };
  open.push(shutdown);
  const emit = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
  return { tools, list, sent, statuses, activities, delivered, usage, call, sessionId, shutdown, emit, ctx, link };
}

async function until(check: () => boolean, ms: number) {
  for (const end = Date.now() + ms; !check(); await sleep(50)) if (Date.now() > end) assert.fail("timed out");
}

const pgrep = (pattern: string) => { try { execFileSync("pgrep", ["-f", pattern]); return true; } catch { return false; } };
const taskDir = (sessionId: string, name: string) => join(agentDir, "subagents", sessionId, name);

test("new delegations require an exact model and supported effort; profiles cannot set either", async () => {
  const { tools, call, sessionId } = setup();
  assert.deepEqual(tools.get("subagent").parameters.required, ["agent", "task", "model", "thinking"]);
  for (const key of ["model", "thinking"]) {
    assert.throws(() => parseAgent(`---\nname: bad\ndescription: bad\ntools: read\n${key}: bad\n---`, "bad.md"), /Unknown key/);
  }
  for (const bad of [{ model: "" }, { model: "subagent-test/moc" }, { thinking: "max" }]) {
    await assert.rejects(call("subagent", { agent: "mock", task: "never", ...bad }), /exact provider\/model|thinking level/);
  }
  assert.equal(existsSync(taskDir(sessionId, "mock-1")), false);
});

test("the model sees effective capability profiles, respecting project trust", (t) => {
  const local = join(workdir, ".pi", "agents");
  mkdirSync(local, { recursive: true });
  t.after(() => rmSync(join(workdir, ".pi"), { recursive: true }));
  writeFileSync(join(local, "readonly.md"), "---\nname: readonly\ndescription: Project override.\ntools: read\n---\n");
  const description = setup().tools.get("subagent").description;
  assert.match(description, /readonly: Project override/);
  assert.doesNotMatch(description, /inspect Git|terra/i);
  assert.doesNotMatch(setup({}, undefined, false).tools.get("subagent").description, /Project override/);
  const actual = answers(parent("PROFILES")).at(-1)!;
  assert.match(actual, /mock: Test profile/);
  assert.match(actual, /workspace: .*shell/);
  assert.match(actual, /web: .*Exa/);
  assert.doesNotMatch(actual, /old: Test profile/);
});

test("bundled capabilities are enforced; only web calls the two global Exa tools", async (t) => {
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
  const reader = await call("subagent", { agent: "readonly", task: "PROBE", thinking: "medium" });
  assert.equal(reader.isError, false, reader.content[0].text);
  assert.equal(reader.content[0].text.split("\n")[1], "subagent-test/mock:medium find,git_diff,git_log,git_show,git_status,grep,ls,read");
  const worker = await call("subagent", { agent: "workspace", task: "PROBE", thinking: "low" });
  assert.equal(worker.content[0].text.split("\n")[1], "subagent-test/mock:low bash,edit,find,grep,ls,read,write");
  assert.equal(existsSync(log), false);
  const result = await call("subagent", { agent: "web", task: "RESEARCH", thinking: "high" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.equal(result.content[0].text.split("\n")[1], "subagent-test/mock:high mcp__exa__web_fetch_exa,mcp__exa__web_search_exa");
  assert.equal(readFileSync(log, "utf8"), "started\nweb_search_exa\nweb_fetch_exa\n");
  assert.equal(result.usage.totalTokens, 36);
  assert.deepEqual(usage, []);
});

test("a real readonly worker can review a diff without a shell or a parent-supplied file", async () => {
  const repo = join(home, "review");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "--no-gpg-sign", "-qm", "base");
  writeFileSync(join(repo, "change"), "staged\n");
  git("add", "change");
  writeFileSync(join(repo, "change"), "staged\nunstaged\n");
  const review = await setup().call("subagent", { agent: "readonly", task: "REVIEW", cwd: repo, thinking: "high" });
  assert.equal(review.isError, false, review.content[0].text);
  assert.match(review.content[0].text, /\+staged\n\+unstaged/);
});

test("the worker's final answer is the result, with its usage and files", async () => {
  const { call, sessionId } = setup();
  const result = await call("subagent", { agent: "mock", task: "PROMPT_CHECK" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /^\[subagent mock-1 · mock · subagent-test\/mock off · done · 12 tokens · \$0\.0010\]\nEcho: PROMPT_CHECK$/);
  assert.equal(result.usage.totalTokens, 12);
  const dir = taskDir(sessionId, "mock-1");
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.status, "done");
  assert.equal(meta.loadout.model, "subagent-test/mock");
  assert.ok(readdirSync(join(dir, "session")).some((file) => file.includes(meta.sessionId)));
  assert.equal(readFileSync(join(dir, "result.md"), "utf8"), "Echo: PROMPT_CHECK\n");
});

test("the worker constrains provider collisions and refuses a fuzzy substitute", async () => {
  const { call } = setup();
  const exact = await call("subagent", { agent: "mock", task: "PROBE", model: "subagent-test/nested/id" });
  assert.equal(exact.isError, false, exact.content[0].text);
  assert.match(exact.content[0].text, /\nsubagent-test\/nested\/id:undefined/);
  const gone = await call("subagent", { agent: "mock", task: "PROBE", model: "subagent-test/gone" });
  assert.ok(gone.isError, gone.content[0].text);
  assert.match(gone.content[0].text, /selection mismatch/);
  assert.equal(gone.usage.totalTokens, 0);
});

test("a task starting with @ reaches the worker as text", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "@nofile here" });
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /\nEcho: +@nofile here/);
});

test("an error stop reason fails although pi exits 0", async () => {
  const result = await setup().call("subagent", { agent: "mock", task: "ERROR" });
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "failed");
  assert.match(result.content[0].text, /\nSubagent mock-1 failed: stop reason error \(Deliberate mock failure\.\)/);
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
    onUpdate: (text) => { updates.push(text); if (text === `q${i} · mock · subagent-test/mock off: running`) started.push(`q${i}`); },
  })));
  assert.ok(results.every((result) => !result.isError));
  assert.deepEqual(started, ["q0", "q1", "q2", "q3", "q4"]);
  assert.ok(updates.includes("q4 · mock · subagent-test/mock off: queued (2 ahead)"));
  assert.ok(statuses.includes("󱚝 1"));
  assert.ok(statuses.includes("󱚝 2 +3 queued"));
  assert.deepEqual(activities.map(({ active, queued }) => [active, queued]),
    [[1, 0], [2, 0], [2, 1], [2, 2], [2, 3], [2, 2], [2, 1], [2, 0], [1, 0], [0, 0]]);
  assert.equal(Math.max(...statuses.map((s) => Number(s?.match(/^󱚝 (\d+)/)?.[1] ?? 0))), 2);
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
  assert.match(started.content[0].text, /^Started mock-1 · mock · subagent-test\/mock off in the background \(running\)/);
  await until(() => sent.length === 1, 15_000);
  assert.deepEqual(delivered, [0, 1], "result sent before announcing idle");
  assert.equal(started.usage, undefined);
  assert.deepEqual(usage, [{ kind: "subagent", note: "mock-1", provider: "subagent-test", model: "mock", usage: sent[0]!.message.details.usage }]);
  assert.equal(sent[0]!.message.customType, "subagent-result");
  assert.match(sent[0]!.message.content, /subagent-test\/mock off · done .*\]\nEcho: bg/);
  assert.deepEqual(sent[0]!.options, { deliverAs: "steer", triggerTurn: true });
});

test("wait ignores foreground work and wakes on a queued background failure", async () => {
  const { call, sent } = setup({ concurrency: 1 });
  const foreground = call("subagent", { agent: "mock", task: "WAIT" });
  assert.match((await call("subagent_wait", {})).content[0].text, /No background/);
  await call("subagent", { agent: "mock", task: "ERROR", background: true });
  const result = await call("subagent_wait", {}, { signal: AbortSignal.timeout(15_000) });
  assert.equal(result.content[0].text, "mock-2: failed.");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.message.content, /Deliberate mock failure/);
  assert.equal((await foreground).details.status, "done");
});

test("a deferred cancellation wakes the parent until turn end; a follow-up does not", async () => {
  const { call, emit, sent } = setup({ concurrency: 1 });
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  const wait = () => call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  const cancel = async () => {
    const task = await call("subagent", { agent: "mock", task: "queued", background: true });
    await call("subagent_cancel", { name: task.details.name });
  };
  // A cancellation during retry backoff is deferred even across agent_start.
  await cancel();
  emit("agent_start");
  emit("turn_start");
  assert.match((await wait()).content[0].text, /result is queued/);
  emit("turn_end", { context: { pendingMessages: [sent[0]!.message] } });
  const waiting = wait();
  emit("input", { streamingBehavior: "followUp" });
  await cancel();
  assert.match((await waiting).content[0].text, /cancelled/);
  emit("agent_settled", { aborted: true });
  const next = wait();
  emit("input", { streamingBehavior: "steer" });
  assert.match((await next).content[0].text, /Interrupted/);
});

test("a selected follow-up doesn't consume a steer or result queued during turn preparation", async () => {
  const { call, emit, sent, ctx } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  const followUp = { role: "user" };
  emit("input", { streamingBehavior: "followUp" });
  emit("turn_end", { context: { pendingMessages: [followUp] } });
  // Pi has already selected the follow-up. New arrivals wait until after it.
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("input", { streamingBehavior: "steer" });
  ctx.hasPendingMessages = () => true;
  const deliver = (message: object) => {
    emit("message_start", { message });
    emit("message_start", { message: { role: "assistant" } });
  };
  const wait = () => call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  deliver(followUp);
  assert.match((await wait()).content[0].text, /Interrupted/);
  const result = { role: "custom", ...sent[0]!.message };
  emit("turn_end", { context: { pendingMessages: [result] } });
  deliver(result);
  assert.match((await wait()).content[0].text, /Interrupted/);
  const steer = { role: "user" };
  emit("turn_end", { context: { pendingMessages: [steer] } });
  ctx.hasPendingMessages = () => false;
  deliver(steer);
  const waiting = wait();
  await call("subagent_cancel", { name: "mock-1" });
  assert.match((await waiting).content[0].text, /cancelled/);
});

test("a follow-up during turn preparation cannot hide a duplicate steer behind a result", async () => {
  const { call, emit, sent } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  emit("before_agent_start", { messageType: "user" });
  emit("input", { streamingBehavior: "steer", text: "first" });
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("input", { streamingBehavior: "steer", text: "prompt" });
  const start = (message: object) => emit("message_start", { message });
  start({ role: "user", content: "prompt" });
  start({ role: "user", content: "first" });
  start({ role: "assistant" });
  const result = { role: "custom", ...sent[0]!.message };
  emit("turn_end", { context: { pendingMessages: [result] } });
  emit("input", { streamingBehavior: "followUp", text: "later" });
  emit("turn_start");
  start(result);
  start({ role: "assistant" });
  const wait = await call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  assert.match(wait.content[0].text, /Interrupted/);
});

test("a visible steer cleared behind a selected result is gone before a follow-up", async () => {
  const { call, emit, sent, ctx } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("input", { streamingBehavior: "steer" });
  ctx.hasPendingMessages = () => true;
  const result = { role: "custom", ...sent[0]!.message };
  emit("turn_end", { context: { pendingMessages: [result] } });
  ctx.hasPendingMessages = () => false; // clear_queue while Pi prepares the result
  emit("input", { streamingBehavior: "followUp" });
  ctx.hasPendingMessages = () => true;
  emit("turn_start");
  emit("message_start", { message: result });
  emit("message_start", { message: { role: "assistant" } });
  const waiting = call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  await call("subagent_cancel", { name: "mock-1" });
  assert.match((await waiting).content[0].text, /cancelled/);
});

test("clearing while Pi prepares a selected steer drops the second steer", async () => {
  const { call, emit } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  const first = { role: "user", content: "first" };
  emit("input", { streamingBehavior: "steer", text: "first" });
  emit("input", { streamingBehavior: "steer", text: "second" });
  emit("turn_end", { context: { pendingMessages: [first] } });
  // The first steer has left the queue. clear_queue removes only the second.
  emit("turn_start");
  emit("message_start", { message: first });
  emit("message_start", { message: { role: "assistant" } });
  const waiting = call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  await call("subagent_cancel", { name: "mock-1" });
  assert.match((await waiting).content[0].text, /cancelled/);
});

test("a steer before the first launch cannot consume a later result", async () => {
  const { call, emit, sent, ctx } = setup();
  ctx.hasPendingMessages = () => true;
  const user = { role: "user" };
  emit("input", { streamingBehavior: "steer" });
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("input", { streamingBehavior: "steer" });
  emit("turn_end", { context: { pendingMessages: [user] } });
  emit("message_start", { message: user });
  emit("message_start", { message: { role: "assistant" } });
  const wait = () => call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  assert.match((await wait()).content[0].text, /Interrupted/);
  emit("message_start", { message: { role: "custom", ...sent[0]!.message } });
  assert.match((await wait()).content[0].text, /Interrupted/);
});

test("results queued only after the final turn preview survive abort", async () => {
  const { call, emit, sent } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  emit("turn_end", { context: { pendingMessages: [] } });
  for (let i = 0; i < 2; i++) await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("agent_settled", { aborted: true });
  emit("message_start", { message: { role: "custom", ...sent[0]!.message } });
  emit("message_start", { message: { role: "assistant" } });
  const wait = await call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  assert.match(wait.content[0].text, /result is queued/);
});

test("Esc can discard a queued result without leaving a phantom wakeup", async () => {
  const { call, emit } = setup();
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  await call("subagent", { agent: "mock", task: "bad\0argument", background: true });
  emit("agent_settled", { aborted: true });
  emit("agent_start");
  emit("message_start", { message: { role: "assistant" } });
  const waiting = call("subagent_wait", {}, { signal: AbortSignal.timeout(2000) });
  emit("input", { streamingBehavior: "steer" });
  assert.match((await waiting).content[0].text, /Interrupted/);
});

test("aborting a wait leaves the worker available to other waiters", async () => {
  const { call, sent } = setup();
  await call("subagent", { agent: "mock", task: "one" });
  const started = await call("subagent_continue", { name: "mock-1", message: "two", background: true });
  assert.match(started.content[0].text, /subagent_wait/);
  const controller = new AbortController();
  const interrupted = call("subagent_wait", {}, { signal: controller.signal });
  const waiting = call("subagent_wait", {}, { signal: AbortSignal.timeout(15_000) });
  controller.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  await assert.rejects(call("subagent_wait", {}, { signal: controller.signal }), { name: "AbortError" });
  assert.equal((await waiting).content[0].text, "mock-1: done.");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.message.content, /Echo: one \| two/);
});

test("session shutdown releases waiters, kills background workers and drops their results", async () => {
  const { call, sent, shutdown, statuses, activities, sessionId } = setup({ concurrency: 1 });
  await call("subagent", { agent: "mock", task: "HANG", background: true });
  await call("subagent", { agent: "mock", task: "queued", background: true });
  const meta = (name: string) => JSON.parse(readFileSync(join(taskDir(sessionId, name), "meta.json"), "utf8"));
  const id = meta("mock-1").sessionId;
  await until(() => pgrep(id), 15_000);
  const waiting = call("subagent_wait", {});
  await shutdown();
  assert.match((await waiting).content[0].text, /Session closed/);
  assert.equal(pgrep(id), false);
  assert.equal(meta("mock-1").status, "cancelled");
  assert.equal(meta("mock-2").status, "cancelled");
  assert.deepEqual(activities, [{ active: 1, queued: 0 }, { active: 1, queued: 1 }]);
  assert.equal(sent.length, 0);
  assert.equal(statuses.at(-1), undefined);
});

test("subagent_cancel kills an active background worker without starting another turn", async () => {
  const { call, sent, usage, delivered, ctx, link } = setup();
  await call("subagent", { agent: "sleeper", task: "SLEEP", background: true });
  await until(() => pgrep("sleep 47.31"), 15_000);
  await call("subagent_cancel", { name: "sleeper-1" });
  await until(() => sent.length === 1 && !pgrep("sleep 47.31"), 6000);
  assert.equal(sent[0]!.message.details.status, "cancelled");
  assert.equal(sent[0]!.options.triggerTurn, false);
  assert.equal(link.pending(), true);
  Object.assign(ctx.sessionManager, { getEntries: () => [{ type: "custom_message", details: sent[0]!.message.details }] });
  assert.equal(link.pending(), false); // no subagent_wait required before starting a thread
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
  const { call, sent, sessionId, list } = setup({ concurrency: 1 });
  await call("subagent", { agent: "mock", task: "WAIT", name: "first", background: true });
  const queued = await call("subagent", { agent: "mock", task: "never", name: "second", background: true });
  assert.match(queued.content[0].text, /\(queued\)/);
  await assert.rejects(call("subagent_continue", { name: "second", message: "x", model: "subagent-test/second" }), /still queued/);
  assert.match(await list(), /second · mock · subagent-test\/mock off · queued/);
  const waiting = call("subagent_wait", {});
  assert.match((await call("subagent_cancel", { name: "second" })).content[0].text, /^Cancelled second/);
  assert.equal((await waiting).content[0].text, "second: cancelled.");
  await until(() => sent.length === 2, 15_000);
  const dir = taskDir(sessionId, "second");
  assert.equal(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).status, "cancelled");
  assert.deepEqual(readdirSync(join(dir, "session")), []);
  assert.equal(sent.find((s) => s.message.details.name === "second")!.options.triggerTurn, false);
  await assert.rejects(call("subagent_cancel", { name: "second" }), /No running or queued subagent/);
});

test("continuation preserves session and capabilities, updates model and effort independently across reloads", async () => {
  const first = setup();
  const name = "cont-1";
  await first.call("subagent", { agent: "cont", task: "one", thinking: "high" });
  const second = await first.call("subagent_continue", { name, message: "two", model: "subagent-test/second" });
  assert.match(second.content[0].text, /mock high → subagent-test\/second high · done .*\]\nEcho: one \| two$/);
  assert.equal(second.details.model, "subagent-test/second");
  assert.equal(second.details.thinking, "high");
  await first.shutdown();
  rmSync(join(agentDir, "agents", "cont.md"));
  const reloaded = setup({}, first.sessionId);
  assert.match(await reloaded.list(), /cont-1 · cont · subagent-test\/mock high → subagent-test\/second high · done/);
  const probe = () => reloaded.call("subagent_continue", { name, message: "PROBE" });
  assert.match((await probe()).content[0].text, /\nsubagent-test\/second:high read$/);
  const third = await reloaded.call("subagent_continue", { name, message: "PROBE", thinking: "low" });
  assert.match(third.content[0].text, /second high → subagent-test\/second low · done .*\]\nsubagent-test\/second:low read$/);
  await assert.rejects(reloaded.call("subagent_continue", { name, message: "x", model: "invalid" }), /exact provider/);
  const last = await probe();
  assert.match(last.content[0].text, /\nsubagent-test\/second:low read$/);
  assert.equal(last.details.previous.length, 2);
  assert.equal(readdirSync(join(taskDir(first.sessionId, name), "session")).length, 1);
  await assert.rejects(reloaded.call("subagent_continue", { name: "missing", message: "x" }), /No subagent named 'missing'/);
});

test("continuations stay in the original directory and require the saved transcript", async () => {
  const { call, sessionId } = setup();
  const name = "aliased";
  const cwd = join(home, "alias");
  symlinkSync(workdir, cwd);
  await call("subagent", { name, agent: "mock", task: "one", cwd });
  const dir = taskDir(sessionId, name);
  assert.equal(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).loadout.cwd, realpathSync(workdir));
  rmSync(cwd);
  symlinkSync(home, cwd);
  const again = () => call("subagent_continue", { name, message: "two" });
  assert.match((await again()).content[0].text, /Echo: one \| two$/);
  rmSync(join(dir, "session"), { recursive: true });
  await assert.rejects(again(), /transcript.*fresh/i);
});

test("worker ownership fences both sides of a thread boundary, including persisted continuations", async () => {
  const a = setup();
  const owner = { assignment: "first", revision: 1 };
  const scope = () => ({ owner, enqueue() { throw new Error("paused while enqueueing"); }, pending: () => true });
  const task = { agent: "mock", name: "restricted", task: "one", background: true };
  const again = { name: task.name, message: "two" };
  await a.call("subagent", { ...task, background: false, name: "ordinary" });
  a.link.binding = scope;
  await assert.rejects(a.call("subagent_continue", { ...again, name: "ordinary" }), /different assignment/);
  await assert.rejects(a.call("subagent", task), /paused while enqueueing/);
  assert.match(await a.list(), /restricted .*failed · first r1/);
  assert.match((await a.call("subagent_wait", {})).content[0].text, /result is queued/);
  assert.deepEqual(a.sent, []);
  await a.shutdown();
  const b = setup({}, a.sessionId);
  await assert.rejects(b.call("subagent_continue", again), /different assignment/);
  b.link.binding = scope;
  owner.revision++;
  await assert.rejects(b.call("subagent_continue", again), /different assignment/);
  owner.revision--;
  owner.assignment = "second";
  await assert.rejects(b.call("subagent_continue", again), /different assignment/);
  owner.assignment = "first";
  await assert.rejects(b.call("subagent_continue", again), /transcript.*fresh/i);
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
  { cwd: workdir, encoding: "utf8", timeout: 20_000, env: { ...process.env, PI_SUBAGENT: "" } });
  return out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const answers = (events: any[]) => events.filter((e) => e.type === "message_end" && e.message.role === "assistant")
  .map((e) => e.message.content.map((p: any) => (p.type === "text" ? p.text : "")).join(""));

test("a real pi parent loads the extension and gets the worker's answer", async () => {
  const events = parent("SPAWN");
  const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "subagent");
  assert.equal(end.result.usage.totalTokens, 12);
  assert.equal(events.some((e) => e.type === "entry_appended" && e.entry.type === "usage"), false);
  assert.match(answers(events).at(-1)!, /^Tool said: \[subagent mock-1 .*\]\nEcho: inner$/);
});

test("a real Pi parent waits once and sees the answer and usage exactly once", () => {
  const events = parent("JOIN");
  const calls = events.filter((e) => e.type === "tool_execution_end");
  assert.deepEqual(calls.map((e) => e.toolName), ["subagent", "subagent_wait"]);
  assert.match(calls[0].result.content[0].text, /subagent_wait/);
  assert.match(calls[1].result.content[0].text, /mock-1: done|result is queued/);
  assert.equal(calls[1].result.usage, undefined);
  assert.equal(events.filter((e) => e.type === "entry_appended" && e.entry.type === "usage").length, 1);
  assert.equal(events.filter((e) => e.type === "message_end" && e.message.customType === "subagent-result").length, 1);
  assert.match(answers(events).at(-1)!, /Echo: WAIT/);
});

test("a busy parent sees a background result between its tool calls", async () => {
  // The mock parent starts a background worker, then naps in bash until the result is in its context.
  const said = answers(parent("BUSY"));
  assert.ok(!said.includes("Never saw the result"), "the result waited for the parent's run to end");
  assert.equal(said.at(-1), "Saw the result mid-run");
});

function rpcParent() {
  return new RpcClient({
    cliPath: process.env.PI_TEST_CLI ?? join(import.meta.dirname, "../node_modules/.bin/pi"), cwd: workdir, model: "subagent-test/mock",
    args: ["--no-session", "--no-extensions", "-e", fixture, "-e", join(import.meta.dirname, "../index.ts")],
  });
}

test("one-at-a-time steering drains interleaved results before waiting on a slow sibling", async () => {
  const client = rpcParent();
  const messages: string[] = [];
  client.onEvent((e) => {
    if (e.type !== "message_end") return;
    const m = e.message;
    if (m.role === "user" || (m.role === "custom" && m.customType === "subagent-result") ||
        (m.role === "toolResult" && m.toolName === "subagent_wait")) messages.push(m.role);
  });
  try {
    await client.start();
    await client.setSteeringMode("one-at-a-time");
    await client.promptAndWait("QUEUE", undefined, 15_000);
    assert.deepEqual(messages, ["user", "custom", "toolResult", "user", "toolResult", "user", "toolResult", "custom"]);
    const dir = taskDir((await client.getState()).sessionId, "slow");
    const status = () => JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).status;
    assert.equal(status(), "running");
    await client.newSession();
    assert.equal(status(), "cancelled");
  } finally { await client.stop(); }
});

for (const prompt of ["DUPLICATE", "EXPANDED"]) {
  test(`initial prompt and identical queued steer are separate deliveries: ${prompt}`, async () => {
    const client = rpcParent();
    try {
      await client.start();
      await client.setSteeringMode("one-at-a-time");
      await client.promptAndWait("IDLE_HANG", undefined, 15_000);
      const events = await client.promptAndWait(prompt, undefined, 10_000);
      const messages = events.flatMap((e) => e.type === "message_end" ? [e.message] : []);
      const users = messages.filter((m) => m.role === "user");
      assert.equal(users.length, prompt === "DUPLICATE" ? 3 : 4);
      assert.deepEqual(users.at(-1)?.content, users[0]?.content);
      assert.ok(messages.some((m) => m.role === "toolResult" && m.toolName === "subagent_wait" &&
        m.content[0]?.type === "text" && m.content[0].text === "Interrupted by user input."));
    } finally { await client.stop(); }
  });
}

for (const prompt of ["FLUSHED", "DEFERRED"]) {
  test(`a cancellation during startup is ${prompt.toLowerCase()} in Pi`, async () => {
    const client = rpcParent();
    let waiting = false;
    const messages: string[] = [];
    client.onEvent((e) => {
      if (e.type === "tool_execution_start" && e.toolName === "subagent_wait") waiting = true;
      if (e.type !== "message_end") return;
      const m = e.message;
      if (m.role === "custom" && m.customType === "subagent-result") messages.push("cancelled");
      if (m.role === "toolResult" && m.toolName === "subagent_wait") {
        messages.push(m.content[0]?.type === "text" ? m.content[0].text : "");
      }
    });
    try {
      await client.start();
      await client.promptAndWait("PAIR", undefined, 15_000);
      const done = client.promptAndWait(prompt, undefined, 15_000);
      if (prompt === "FLUSHED") {
        await until(() => waiting, 10_000);
        await client.steer("interrupt");
      }
      await done;
      assert.deepEqual(messages, prompt === "FLUSHED"
        ? ["cancelled", "Interrupted by user input."] : ["A background result is queued.", "cancelled"]);
    } finally { await client.stop(); }
  });
}

for (const prompt of ["DRAIN", "CLEARED", "CLEARED_STEER", "DURING"]) {
  test(`RPC abort with a backlog across prompts: ${prompt}`, async () => {
    const client = rpcParent();
    let continued = 0;
    let ending = false;
    let delivered = 0;
    let waiting = 0;
    let startupSteer = false;
    const waits: string[] = [];
    client.onEvent((e) => {
      if (e.type === "tool_execution_end" && e.toolName === "subagent_continue") continued++;
      if (e.type === "entry_appended" && e.entry.type === "custom" && e.entry.customType === "ending") ending = true;
      if (e.type === "tool_execution_start" && e.toolName === "subagent_wait") waiting++;
      if (e.type !== "message_end") return;
      const m = e.message;
      if (m.role === "custom" && m.customType === "subagent-result") delivered++;
      if (m.role === "user" && JSON.stringify(m.content).includes("during startup")) startupSteer = true;
      if (m.role === "toolResult" && m.toolName === "subagent_wait") {
        waits.push(m.content[0]?.type === "text" ? m.content[0].text : "");
      }
    });
    try {
      await client.start();
      await client.setSteeringMode("one-at-a-time");
      await client.prompt("ABORT_QUEUE");
      await until(() => continued === 2, 10_000);
      const abort = client.abort();
      await until(() => ending, 10_000);
      if (prompt === "DURING") await client.clearQueue();
      writeFileSync(join(workdir, "release"), "");
      await abort;
      assert.ok(delivered < 2);
      // The last two results arrived in agent_end, after the final turn preview.
      const { sessionId } = await client.getState();
      for (const name of ["late1", "late2"]) {
        assert.equal(JSON.parse(readFileSync(join(taskDir(sessionId, name), "meta.json"), "utf8")).status, "done");
      }
      if (prompt === "DRAIN") {
        await client.promptAndWait(prompt, undefined, 15_000);
        assert.ok(waits.length > 0);
        assert.equal(delivered, 4);
      } else {
        if (prompt !== "DURING") await client.clearQueue();
        const done = client.promptAndWait(prompt, undefined, 15_000);
        await until(() => waiting === (prompt === "DURING" ? 2 : 1), 10_000);
        assert.equal(startupSteer, prompt === "CLEARED_STEER");
        await client.steer("interrupt");
        await done;
        assert.deepEqual(waits, prompt === "DURING"
          ? ["A background result is queued.", "Interrupted by user input."] : ["Interrupted by user input."]);
      }
    } finally {
      await client.stop();
      rmSync(join(workdir, "release"), { force: true });
    }
  });
}

test("aborting a real Pi wait leaves the worker to wake the idle parent once", async () => {
  const client = rpcParent();
  const release = join(workdir, "release");
  let waiting = false;
  let delivered = 0;
  let settled = 0;
  client.onEvent((e) => {
    if (e.type === "tool_execution_start" && e.toolName === "subagent_wait") waiting = true;
    if (e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-result") delivered++;
    if (e.type === "agent_settled") settled++;
  });
  try {
    await client.start();
    await client.prompt("ABORT_WAIT");
    await until(() => waiting, 10_000);
    await client.clearQueue(); // the TUI clears steering before Esc aborts
    await client.abort();
    assert.equal(settled, 1);
    assert.equal(delivered, 0);
    writeFileSync(release, "");
    await until(() => settled === 2, 15_000);
    assert.equal(delivered, 1);
    assert.match(await client.getLastAssistantText() ?? "", /Echo: GATE/);
  } finally {
    await client.stop();
    rmSync(release, { force: true });
  }
});

test("a background result wakes an idle Pi parent before activity clears, and counts once", async () => {
  const client = rpcParent();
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
  writeFileSync(join(agentDir, "agents", "readonly.md"), "---\nname: readonly\ndescription: Broken override.\ntools: read\nisolation: worktree\n---\n");
  const { agents, warnings } = discoverAgents(workdir, false);
  const names = agents.map((agent) => agent.name);
  assert.ok(!names.includes("old") && !names.includes("readonly"));
  assert.ok(names.includes("workspace") && names.includes("web"));
  assert.ok(warnings.some((w) => w.includes("old.md: Unknown key: isolation")));
  await assert.rejects(setup().call("subagent", { agent: "old", task: "x" }), /Unknown profile 'old'[\s\S]*Unknown key: isolation/);
});
