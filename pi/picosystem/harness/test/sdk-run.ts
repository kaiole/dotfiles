import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR!;
// Never run this helper directly against an installed CLI or agent directory.
assert.equal(process.env.HOME, cwd);
assert.equal(process.env.PATH, cwd);
assert.equal(process.env.PI_OFFLINE, "1");
assert.equal(agentDir, `${cwd}/agent`);
assert.ok(readFileSync("codex", "utf8").includes('const threadId = "test-thread";'));
const { createAgentSession, CustomEditor, DefaultResourceLoader, SettingsManager, SessionManager } = await import(process.env.PI_SDK!);
const { KeybindingsManager } = await import(new URL("core/keybindings.js", process.env.PI_SDK!));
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
  additionalExtensionPaths: ["threads/index", "harness/index", "jobs/index", "delegate/test/fixtures/mock-provider",
    ...(process.argv[2] === "controls" ? ["footer/index"] : [])]
    .map(name => fileURLToPath(new URL(`../../${name}.ts`, import.meta.url))),
  extensionFactories: [(pi: any) => {
    extension = pi;
    pi.on("input", async () => {
      if (switchOnInput) {
        const result = await session.extensionRunner.emit({ type: "session_before_switch", reason: "new" });
        assert.equal(result.cancel, true);
        await pi.setModel(switchOnInput);
      }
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
const keys = new KeybindingsManager();
const tui = { getFocusedComponent: () => editor, hasOverlay: () => false, requestRender() {} };
const editor = new CustomEditor(tui, {}, keys);
editor.onAction("app.thinking.cycle", () => session.cycleThinkingLevel());
let widget: any;
const status = new Map<string, string>();
const harnessStatuses: string[] = [];
let display: { render(width: number): string[] };
const choices: (string | undefined)[] = [], menus: string[][] = [];
let beforeSelect: ((signal: AbortSignal) => Promise<void>) | undefined;
const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
const uiContext = {
  notify: (text: string) => notices.push(text),
  getEditorText: () => editor.getText(),
  onTerminalInput(fn: (data: string) => { consume?: boolean } | undefined) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  async custom(factory: Function) {
    let result: boolean | undefined;
    const box = await factory({ terminal: { columns: 120, rows: 36 }, requestRender() {} },
      { fg: (_: string, s: string) => s, style: (s: string) => s }, { matches: (data: string, name: string) => data === name },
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
  async select(title: string, items: string[], options: { signal: AbortSignal }) {
    menus.push(items);
    if (!choices.length) errors.push(`Unexpected picker: ${title}`);
    const prefix = choices.shift(); // undefined simulates Esc
    const answer = prefix === undefined ? undefined : items.find(item => item.startsWith(prefix));
    if (prefix !== undefined && !answer) errors.push(`Missing ${prefix} in ${title}: ${items.join(", ")}`);
    const hook = beforeSelect;
    beforeSelect = undefined;
    await hook?.(options.signal);
    return answer;
  },
  setStatus(key: string, value: string | undefined) {
    if (key.startsWith("harness") && value) harnessStatuses.push(value);
    if (value) status.set(key, value);
    else status.delete(key);
  },
  setFooter(factory: Function) {
    display = factory({ requestRender() {} }, { fg: (_: string, s: string) => s }, {
      getExtensionStatuses: () => status, getGitBranch() {}, onBranchChange: () => () => {},
    });
  },
  setWidget(key: string, factory?: Function) {
    if (key !== "harness-effort") return;
    widget?.dispose();
    widget = factory?.(tui);
  },
};
function submit(text: string) {
  for (const listen of listeners) listen(text); // before the next paste reaches the editor
  editor.setText(text);
  for (const listen of listeners) if (listen("\r")?.consume) return false;
  editor.setText("");
  return true;
}
function ask(text: string, opts?: object) {
  assert.ok(submit(text));
  return session.prompt(text, { source: "interactive", ...opts });
}
// Pi dispatches commands before the input hook, even while streaming.
async function blockedControls(send: (command: string) => Promise<void> = ask) {
  const leaf = sm.getLeafId(), dialogs = prompts.length, count = launches();
  for (const command of ["/harness reset", "/fast on", "/harness settings"]) await send(command);
  assert.equal(sm.getLeafId(), leaf);
  assert.equal(prompts.length, dialogs);
  assert.equal(launches(), count);
}
try {
  await session.bindExtensions({ mode: "tui", uiContext, onError: (e: any) => errors.push(e.error) });
  const model = session.modelRuntime.getModel("harness", "codex");
  assert.ok(model);
  await session.setModel(model);
  for (const id of ["claude", "antigravity"]) assert.ok(session.modelRuntime.getModel("harness", id));
  assert.equal(launches(), 0);
  if (process.argv[2] === "controls") await controls();
  else await admission(model);
  assert.deepEqual(errors, []);
} finally { session.dispose(); }

async function admission(model: any) {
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
  await blockedControls();
  workerPending = false;
  extension.events.emit("jobs:connect", {
    pending: () => jobsPending,
    bind: (check: () => boolean) => { jobsAllowed = check; },
  });
  jobsPending = true;
  await ask("job pending delivery");
  await blockedControls();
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
  await blockedControls();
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
  await blockedControls();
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
  assert.deepEqual(harnessStatuses, []);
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
  assert.equal(editor.getText(), "pending native input");
  await Promise.resolve(); // identical buffered input must not erase the original capture
  assert.equal(submit("/harness reset"), false);
  await blockedControls(command => session.prompt(command));
  assert.equal(submit("second native input"), false);
  assert.equal(editor.getText(), "second native input");
  // Switch without sending the draft.
  editor.setText("");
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
}

async function controls() {
  delete process.env.PI_OFFLINE; // As above, only our fake CLI is on PATH.
  const footer = () => display.render(140)[0].trim().split(/  +/)[0];
  const fast = "󱐋 GPT-6.3 Astra (CDX) · persistent";
  let streaming: string[] | undefined;
  session.subscribe((event: any) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") streaming = display.render(140);
  });
  async function local(...commands: string[]) {
    const before = launches(), messages = session.messages.length;
    for (const command of commands) await ask(command);
    assert.equal(launches(), before, commands.join(", "));
    assert.equal(session.messages.length, messages);
  }
  async function pick(command: string, ...steps: (string | undefined)[]) {
    const before = menus.length;
    choices.push(...steps);
    await ask(command);
    assert.deepEqual(errors, []);
    assert.deepEqual(choices, [], notices.at(-1));
    return menus.slice(before);
  }
  async function turn(text: string, mode: "start" | "resume", tier?: "priority" | "default", effort?: string, model?: string) {
    const offset = requests().length, count = launches(), before = notices.length;
    streaming = undefined;
    await ask(text);
    assert.equal(launches(), count + 1, notices.at(-1));
    assert.equal(session.getLastAssistantText(), `reply: ${text}`, session.messages.at(-1)?.errorMessage);
    const packets = requests().slice(offset);
    assert.deepEqual(packets.map(p => p.method), ["initialize", "initialized", `thread/${mode}`,
      ...(tier || effort ? ["model/list", "model/list"] : []),
      ...(tier === "priority" ? ["experimentalFeature/list"] : []), "turn/start"]);
    assert.deepEqual(packets[2].params, {
      cwd, sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user",
      ...(mode === "resume" && { threadId: "test-thread", excludeTurns: true }),
      ...(model && { model }), ...(effort && { config: { model_reasoning_effort: effort } }),
    });
    if (tier || effort) {
      assert.equal(packets[3].params.modelProvider, "openai");
      assert.equal(packets[4].params.cursor, "more");
    }
    if (tier === "priority") assert.deepEqual(packets.at(-2).params, { names: ["fast_mode"], threadId: "test-thread" });
    assert.deepEqual(packets.at(-1).params, {
      threadId: "test-thread", input: [{ type: "text", text, text_elements: [] }], ...(tier && { serviceTierForTurn: tier }),
    });
    assert.equal(status.get("harness"), undefined);
    assert.deepEqual(notices.slice(before), ["Mock turn settled"]); // the test provider's own notification
    assert.deepEqual(streaming, display.render(140), "identity and meters are live during the reply");
    assert.match(footer(), /\(CDX\) · /);
  }

  const complete = async (name: string, prefix: string) => {
    const command = session.extensionRunner.getCommand(name);
    return (await command.getArgumentCompletions(prefix)).map((item: any) => item.value);
  };
  assert.ok((await complete("harness", "s")).includes("settings"));
  assert.deepEqual((await complete("fast", "")).sort(), ["default", "off", "on"]);
  assert.equal(footer(), "Default (CDX)");
  assert.equal(display.render(140)[1].trim(), "");
  const initial = sm.getLeafId();
  await local("/harness", "/harness status");
  assert.match(notices.at(-1)!, /fresh/i);
  await session.prompt("/fast on"); // startup, not an editor submission
  await session.prompt("/harness settings", { source: "extension" });
  assert.match(notices.at(-1)!, /Pi editor/);
  const beforeControls = notices.length;
  const [speeds] = await pick("/fast", undefined);
  for (const label of ["Default", "Standard", "Fast"]) assert.ok(speeds.some(s => s.startsWith(label)));
  assert.equal(prompts.length, 0);
  await local("/fast on", "/harness settings"); // default button in each review is Cancel
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /cost|quota|usage|limit/i);
  assert.match(prompts[1], /account/i);
  assert.equal(sm.getLeafId(), initial);
  assert.equal(launches(), 0);

  accept = true;
  await local("/fast on"); // CLI default; no catalog or prompt consent yet
  assert.equal(prompts.length, 3);
  assert.equal(footer(), "󱐋 Default (CDX)");
  const enabled = sm.getLeafId();
  assert.notEqual(enabled, initial);
  const staged = ["Model", "test-model", "Effort", "high", "Speed", "Standard"];
  const shown = await pick("/harness settings", ...staged, undefined);
  assert.ok(!shown[1].some(s => s.includes("hidden-model")));
  for (const label of ["Fast", "Ultrafast", "Flex"]) assert.ok(shown[5].some(s => s.startsWith(label)));
  assert.ok((await complete("harness", "model t")).includes("model test-model"));
  assert.ok((await complete("harness", "effort h")).includes("effort high"));
  assert.equal(prompts.length, 4);
  assert.match(prompts[3], /account/i);
  assert.equal(sm.getLeafId(), enabled, "Esc must discard even a multi-field edit");
  assert.equal(launches(), 1);
  const probe = requests();
  assert.deepEqual(probe.map(p => p.method), ["initialize", "initialized", "model/list", "model/list"]);
  assert.equal(probe[0].params.capabilities.experimentalApi, false);
  assert.equal(probe[3].params.cursor, "more");
  await turn("CLI default model", "start", "priority");
  assert.equal(prompts.length, 5);
  assert.match(prompts[4], /later Pi models/);
  assert.deepEqual(notices.slice(beforeControls), ["Mock turn settled"], "cancel, apply and submit should not print summaries");
  await local("/harness status");
  assert.match(notices.at(-1)!, /gpt-6.3-astra/);
  assert.match(notices.at(-1)!, /last.*2100.*100000/i);
  assert.equal(footer(), fast);
  const [identity, metrics] = display.render(140);
  assert.match(identity, /^ 󱐋 GPT-6\.3 Astra \(CDX\) · persistent +~$/);
  assert.match(metrics.trim(), /^2% \[2\.1k\/100k\] \| 23% \[󰜉 \d+:\d\d[ap]m\]$/);
  assert.ok(display.render(16).every(line => [...stripVTControlCharacters(line)].length <= 16));
  await local("/harness effort high", "/harness effort default");
  assert.equal(footer(), fast); // a preference that never reached Codex cannot stick
  const cycle = () => editor.handleInput("\x1b[Z"); // Shift+Tab in the installed CustomEditor
  cycle();
  assert.equal(footer(), "󱐋 GPT-6.3 Astra (CDX) · medium");
  cycle();
  await turn("change effort only", "resume", "priority", "high");
  // No usage in this reply: keep the last measurements for an exact resume.
  assert.equal(display.render(140)[1], metrics);
  await local("/harness reset");
  assert.equal(footer(), "󱐋 Default (CDX) · high");
  assert.equal(display.render(140)[1].trim(), "");
  await turn("reset retains choices", "start", "priority", "high");
  await local("/harness fast off");
  await turn("force Standard", "resume", "default", "high");
  assert.equal(footer(), "GPT-6.3 Astra (CDX) · high");
  assert.match(display.render(140)[1].trim(), /^\[2\.1k\/\?\] \| 23%/);
  await local("/harness status");
  assert.match(notices.at(-1)!, /base tier: priority/i); // thread readback, not a turn receipt
  await local("/fast default");
  assert.equal(footer(), "󱐋 GPT-6.3 Astra (CDX) · high");
  await turn("inherit native tier", "resume", undefined, "high");
  await local("/harness effort default");
  assert.match(notices.at(-1)!, /fresh.*effort/i);
  await turn("inherit both", "start");

  await pick("/harness settings", ...staged, "Apply");
  await turn("staged changes", "start", "default", "high", "test-model");
  await local("/harness effort default");
  assert.equal(footer(), "test-model (CDX)"); // don't display the prior explicit effort
  await turn("explicit model bypasses saved effort", "resume", "default", undefined, "test-model");
  await local("/fast on");
  assert.equal(footer(), "󱐋 test-model (CDX) · persistent");
  await local("/harness model gpt-6.3-astra", "/harness effort persistent", "/fast on");
  assert.equal(footer(), fast);
  await turn("explicit choices", "start", "priority", "persistent", "gpt-6.3-astra");
  await local("/harness model gpt-6.3-astra");
  assert.equal(footer(), fast);
  assert.match(notices.at(-1)!, /new conversation/); // same identity but a reset
  await local("/harness model default");
  await turn("model switch drops premium", "start");

  continued = true;
  await ask("unsolicited continuation after a successful turn");
  assert.equal(session.messages.at(-1).stopReason, "error");
  assert.equal(footer(), "Default (CDX)");
  assert.equal(display.render(140)[1].trim(), "");

  // This model doesn't advertise Fast. Fail before sending text, without
  // falling back to Standard or Pi retrying the native agent.
  await local("/harness model suggested", "/fast on");
  const offset = requests().length;
  await ask("not for the native agent");
  assert.equal(session.messages.at(-1).stopReason, "error");
  assert.deepEqual(requests().slice(offset).map(p => p.method),
    ["initialize", "initialized", "thread/start", "model/list", "model/list"]);
  assert.doesNotMatch(readFileSync("requests", "utf8"), /not for the native agent/);
  assert.equal(status.get("harness"), undefined);
  assert.equal(footer(), "󱐋 suggested (CDX)");
  assert.deepEqual(harnessStatuses, []);

  // Even a stale select implementation returning a choice after cancellation
  // must not write to the new model or leave Codex in the footer.
  const regular = session.modelRuntime.getModel("subagent-test", "mock");
  const count = launches(), dialogs = prompts.length;
  const options = () => sm.getEntries().filter((e: any) => e.customType === "harness.codex.options").length;
  const saved = options();
  assert.ok(saved > 0);
  let signal: AbortSignal | undefined;
  beforeSelect = async active => {
    signal = active;
    await blockedControls(command => session.prompt(command));
    await session.setModel(regular);
  };
  await pick("/fast", "Standard");
  assert.ok(signal?.aborted);
  assert.equal(session.model.provider, "subagent-test");
  const regularFooter = display.render(140);
  assert.doesNotMatch(regularFooter.join(" "), /CDX|󱐋|23%|2\.1k\/100k/);
  assert.match(regularFooter[1], /%/); // back to Pi's context
  const leaf = sm.getLeafId();
  await local("/fast on");
  assert.match(notices.at(-1)!, /codex/i);
  assert.equal(sm.getLeafId(), leaf);
  assert.equal(options(), saved);
  assert.equal(prompts.length, dialogs);
  assert.equal(launches(), count);

  session.setThinkingLevel("medium");
  cycle();
  assert.equal(session.thinkingLevel, "high", "the regular Pi action still runs");
  await session.setModel(session.modelRuntime.getModel("harness", "codex"));
  await local("/harness model default");
  const defaults = settingsManager.getDefaultThinkingLevel(), start = sm.getLeafId();
  const draft = "unsent draft\nwith a second line";
  editor.setText(draft);
  accept = false;
  cycle();
  await delay(0);
  assert.match(prompts.at(-1)!, /Read Codex models/);
  assert.equal(launches(), count);
  assert.equal(sm.getLeafId(), start);
  assert.equal(editor.getText(), draft);
  accept = true;
  const before = requests().length;
  cycle();
  for (let i = 0; i < 500 && sm.getLeafId() === start; i++) await delay(10);
  assert.equal(footer(), "Default (CDX) · medium", notices.at(-1));
  assert.deepEqual(requests().slice(before).map(p => p.method), ["initialize", "initialized", "model/list", "model/list"]);
  keys.setUserBindings({ "app.thinking.cycle": ["f6"] });
  cycle();
  assert.equal(footer(), "Default (CDX) · medium");
  editor.handleInput("\x1b[17~"); // F6
  assert.equal(footer(), "Default (CDX) · high");
  assert.equal(editor.getText(), draft);
  assert.equal(launches(), count + 1);
  assert.equal(prompts.length, dialogs + 2);
  assert.equal(session.thinkingLevel, "off");
  assert.equal(settingsManager.getDefaultThinkingLevel(), defaults);
  await turn("cycled before first turn", "start", undefined, "high");
  await session.setModel(regular); // drop the picker catalog, but retain this exact thread's validation
  await session.setModel(session.modelRuntime.getModel("harness", "codex"));
  editor.handleInput("\x1b[17~");
  assert.equal(footer(), fast);
  assert.equal(prompts.length, dialogs + 2);
  await turn("cycled on resume", "resume", undefined, "persistent");
}
