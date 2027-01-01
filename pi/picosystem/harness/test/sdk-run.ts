import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR!;
// Never run this helper directly against an installed CLI or agent directory.
assert.equal(process.env.HOME, cwd);
assert.equal(process.env.PATH, cwd);
assert.equal(process.env.PI_OFFLINE, "1");
assert.equal(agentDir, `${cwd}/agent`);
assert.ok(readFileSync("codex", "utf8").includes('const threadId = "test-thread";'));
const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import(process.env.PI_SDK!);
const settingsManager = SettingsManager.inMemory({ retry: { enabled: true }, compaction: { keepRecentTokens: 1 } });
const sm = SessionManager.create(cwd, agentDir);
const errors: string[] = [], notices: string[] = [], prompts: string[] = [], events: string[] = [];
const launches = () => existsSync("launches") ? readFileSync("launches", "utf8").trim().split("\n").length : 0;
const requests = () => readFileSync("requests", "utf8").trim().split("\n").map(line => JSON.parse(line));
let accept = false, transform = false, compete = false, continued = false;
let extension: any, switchOnInput: any;
let jobsAllowed: (() => boolean) | undefined;
let workerPending = false, jobsPending = false;
const workerLink: any = { pending: () => workerPending };
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
  additionalExtensionPaths: ["threads/index", "harness/index", "jobs/index", "delegate/test/fixtures/mock-provider"]
    .map(name => fileURLToPath(new URL(`../../${name}.ts`, import.meta.url))),
  extensionFactories: [(pi: any) => {
    extension = pi;
    pi.on("input", async () => {
      if (switchOnInput) await pi.setModel(switchOnInput);
      if (transform) return { action: "transform", text: "rewritten" };
    });
    pi.on("context_with_system", async ({ messages }: any, ctx: any) => {
      if (!compete) return;
      compete = false;
      // Even an exact-text utility call in the same run must not take the real permit.
      const other = ctx.modelRegistry.streamSimple(ctx.model, { messages: structuredClone(messages) },
        { sessionId: sm.getSessionId(), signal: ctx.signal });
      assert.equal((await other.result()).stopReason, "error");
    });
    pi.on("agent_before_settle", ({ entries }: any) => {
      if (continued) {
        continued = false;
        return { continue: true, entries: [...entries, {
          type: "custom_message", customType: "fixture", content: "unsolicited", display: false,
        }] };
      }
    });
  }],
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager: sm, resourceLoader });
let editor = "";
const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
const uiContext = {
  notify: (text: string) => notices.push(text),
  getEditorText: () => editor,
  onTerminalInput(fn: (data: string) => { consume?: boolean } | undefined) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  async custom(factory: Function) {
    let result: boolean | undefined;
    const box = await factory({ terminal: { columns: 120, rows: 36 }, requestRender() {} },
      { fg: (_: string, s: string) => s }, { matches: (data: string, name: string) => data === name },
      (answer: boolean) => { result = answer; });
    prompts.push(box.render(120).join("\n"));
    if (accept) {
      box.handleInput("tui.select.down");
      box.render(120);
    }
    box.handleInput("tui.select.confirm");
    assert.equal(result, accept);
    return result;
  },
  setStatus() {}, setWidget() {},
};
try {
  await session.bindExtensions({ mode: "tui", uiContext, onError: (e: any) => errors.push(e.error) });
  const model = session.modelRuntime.getModel("harness", "codex");
  assert.ok(model);
  await session.setModel(model);
  for (const id of ["claude", "antigravity"]) assert.ok(session.modelRuntime.getModel("harness", id));
  const submit = (text: string) => {
    for (const listen of listeners) listen(text); // before the next paste reaches the editor
    editor = text;
    for (const listen of listeners) if (listen("\r")?.consume) return false;
    editor = "";
    return true;
  };
  const ask = (text: string, opts?: object) => {
    assert.ok(submit(text));
    return session.prompt(text, { source: "interactive", ...opts });
  };
  const last = () => session.messages.findLast((m: any) => m.role === "assistant");
  session.subscribe((e: any) => { if (e.type === "message_update") events.push(e.assistantMessageEvent.type); });
  await ask("offline");
  assert.match(notices.at(-1)!, /offline/);
  // All resources loaded offline. Now exercise the interactive gate in the
  // isolated SDK process; the executable search path contains only our fake.
  delete process.env.PI_OFFLINE;
  await session.prompt("startup @file text");
  assert.match(notices.at(-1)!, /Pi editor/);
  assert.equal(prompts.length, 0);
  await ask("no consent");
  assert.deepEqual(errors, []);
  assert.equal(prompts.length, 1, notices.join("; "));
  assert.match(prompts[0], /later Pi models/);
  accept = true;
  await ask("/go not a prompt");
  await session.prompt("not human", { source: "extension" });
  await ask("image", { images: [{ type: "image", mimeType: "image/png", data: "AA==" }] });
  settingsManager.setProjectTrusted(false);
  await ask("untrusted");
  settingsManager.setProjectTrusted(true);
  const tools = session.getActiveToolNames();
  session.setActiveToolsByName(["read"]);
  await ask("restricted");
  session.setActiveToolsByName(tools);
  assert.equal(prompts.length, 1);
  assert.equal(launches(), 0);
  extension.events.emit("delegate:connect", workerLink);
  extension.events.emit("delegate:activity", { active: 0, queued: 1 });
  await ask("worker queued");
  extension.events.emit("delegate:activity", { active: 0, queued: 0 });
  workerPending = true;
  await ask("worker pending delivery");
  workerPending = false;
  extension.events.emit("jobs:connect", {
    pending: () => jobsPending,
    bind: (check: () => boolean) => { jobsAllowed = check; },
  });
  jobsPending = true;
  await ask("job pending delivery");
  jobsPending = false;
  assert.equal(prompts.length, 1);
  assert.equal(launches(), 0);
  const shell = { type: "user_bash", command: "mock", cwd, excludeFromContext: false };
  const bash = () => session.extensionRunner.emitUserBash(shell);
  const finishBash = () => session.recordBashResult(shell.command, { output: "", exitCode: 0, cancelled: false, truncated: false });
  // Two submissions can be awaiting hooks before Pi marks a shell running.
  assert.deepEqual(await Promise.all([bash(), bash()]), [undefined, undefined]);
  finishBash();
  await ask("shell still running");
  assert.match(notices.at(-1)!, /failed to launch, reopen Pi/);
  assert.equal(prompts.length, 1);
  assert.equal(launches(), 0);
  finishBash();
  sm.appendMessage({ role: "user", content: "prior private words", timestamp: Date.now() });
  compete = true;
  await ask("literal one 🪐");
  assert.deepEqual(errors, []);
  assert.equal(launches(), 1, JSON.stringify({ notices, last: last()?.errorMessage }));
  assert.equal(session.getLastAssistantText(), "reply: literal one 🪐");
  assert.deepEqual(events, ["text_start", "text_delta", "text_end"]);
  assert.equal(last().usage.totalTokens, 0);
  assert.equal(sm.getEntries().at(-2).data.kind, "ready");
  assert.equal(sm.getLeafEntry().kind, "native_agent");
  assert.equal(sm.getLeafEntry().usage.totalTokens, 50100);
  assert.ok(session.getContextUsage().tokens < 50000);
  assert.equal(sm.getEntries().some((e: any) => e.customType === "thread-input"), false);
  const raw = readFileSync("requests", "utf8");
  assert.doesNotMatch(raw, /prior private words|systemPrompt|toolName/);
  assert.deepEqual(requests().at(-1).params.input, [{ type: "text", text: "literal one 🪐", text_elements: [] }]);
  const other = session.modelRuntime.streamSimple(model, { messages: session.messages }, { sessionId: sm.getSessionId() });
  assert.equal((await other.result()).stopReason, "error");
  await ask("another");
  assert.equal(prompts.length, 2);
  assert.equal(requests().at(-2).method, "thread/resume");
  assert.equal(requests().at(-2).params.threadId, "test-thread");
  assert.equal(sm.getLeafEntry().data.kind, "ready");
  await assert.rejects(session.compact(), /Compaction cancelled/);
  await session.prompt("startup after consent");
  assert.match(notices.at(-1)!, /Pi editor/);
  assert.equal(launches(), 2);
  transform = true;
  await ask("unmodified");
  transform = false;
  assert.equal(launches(), 2);
  await extension.sendMessage({ customType: "test", content: "internal", display: false }, { triggerTurn: true });
  await session.waitForIdle();
  assert.equal(launches(), 2);
  assert.equal(last().stopReason, "error");
  await ask("/harness model test-model");
  await ask("fail");
  assert.equal(last().stopReason, "error");
  assert.equal(launches(), 3);
  assert.equal(requests().at(-2).params.model, "test-model");
  assert.equal(requests().at(-2).method, "thread/start");
  const waiting = ask("wait");
  for (let i = 0; i < 500 && launches() < 4; i++) await delay(10);
  assert.equal(launches(), 4);
  assert.equal(jobsAllowed?.(), false);
  await assert.rejects(bash(), /native agent turn/);
  assert.match(errors.pop()!, /native agent turn/);
  assert.throws(() => workerLink.binding(), /native agent turn/);
  await ask("/threads");
  assert.match(notices.at(-1)!, /native agent turn/);
  const queued = ask("queued", { streamingBehavior: "steer" });
  assert.match(notices.at(-1)!, /steering or follow-ups/); // before any asynchronous attach
  await queued;
  await session.abort();
  await waiting;
  assert.equal(launches(), 4);
  assert.equal(last().stopReason, "aborted");
  assert.equal(jobsAllowed?.(), true);
  continued = true;
  await ask("fresh after abort");
  assert.equal(launches(), 5);
  assert.equal(requests().at(-2).method, "thread/start");
  assert.equal(last().stopReason, "error"); // unsolicited continuation
  const switching = ask("wait");
  for (let i = 0; i < 500 && launches() < 6; i++) await delay(10);
  assert.equal(launches(), 6);
  await session.setModel(session.modelRuntime.getModel("harness", "claude"));
  await switching;
  assert.equal(last().stopReason, "aborted");
  assert.equal(sm.getEntries().findLast((e: any) => e.customType === "harness.codex").data.kind, "spent");
  await ask("/threads");
  assert.match(notices.at(-1)!, /regular Pi model/);

  // A switch *into* harness must not strand a job result or hijack the
  // active run's next request. Use a normal offline provider for both.
  const regular = session.modelRuntime.getModel("subagent-test", "mock");
  await session.setModel(regular);
  session.setThinkingLevel("high");
  for (const pending of ["worker", "job"]) {
    workerPending = pending === "worker";
    jobsPending = pending === "job";
    await session.setModel(model);
    assert.equal(session.model.provider, "subagent-test");
    assert.equal(session.thinkingLevel, "high");
    assert.match(notices.at(-1)!, /Kept subagent-test/);
    await session.sendCustomMessage({ customType: "fixture", content: "automatic delivery", display: false }, { triggerTurn: true });
    await session.waitForIdle();
    assert.equal(last().provider, "subagent-test");
    assert.equal(last().stopReason, "stop");
  }
  workerPending = jobsPending = false;
  const started = new Promise<void>(resolve => {
    const off = session.subscribe((e: any) => { if (e.type === "agent_start") { off(); resolve(); } });
  });
  const regularTurn = ask("WAIT");
  await started;
  await session.setModel(model);
  assert.equal(session.model.provider, "subagent-test");
  assert.equal(session.thinkingLevel, "high");
  await regularTurn;
  assert.equal(last().stopReason, "stop");
  assert.equal(launches(), 6);
  await session.setModel(model);
  assert.equal(session.model.provider, "harness");
  const previous = last();
  // Pi can switch models before the prompt reaches our input hook, too.
  assert.ok(submit("pending native input"));
  assert.equal(submit("pending native input"), false);
  assert.equal(editor, "pending native input");
  await Promise.resolve(); // identical buffered input must not erase the original capture
  assert.equal(submit("second native input"), false);
  assert.equal(editor, "second native input");
  // Switch without sending the draft.
  editor = "";
  await session.setModel(regular);
  submit("next ordinary input"); // TUI can queue this before the first input hook returns.
  await session.prompt("pending native input");
  assert.match(notices.at(-1)!, /model changed/);
  assert.equal(last(), previous);
  await session.prompt("next ordinary input");
  assert.match(session.getLastAssistantText(), /next ordinary input/);
  assert.doesNotMatch(session.getLastAssistantText(), /pending native input/);
  await session.setModel(model);
  const beforeSwitch = last();
  switchOnInput = regular;
  await ask("must not be routed to the regular provider");
  assert.equal(session.model.provider, "subagent-test");
  assert.ok(last() === beforeSwitch || last().stopReason === "aborted", "preflight model switch forwarded the prompt");
  assert.equal(launches(), 6);
  assert.deepEqual(errors, []);
} finally { session.dispose(); }
