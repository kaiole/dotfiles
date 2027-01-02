import assert from "node:assert/strict";
import { test } from "node:test";
import { admission, api } from "../admission.ts";
import type { CodexFooter } from "../settings.ts";

function setup(launch = false, list: Parameters<typeof admission>[4] = async () => []) {
  for (const key of ["PI_THREADS_TOKEN", "PI_OFFLINE", "PI_SUBAGENT"]) delete process.env[key];
  if (launch) process.env.PI_THREADS_TOKEN = "fixture";
  const handlers = new Map<string, Function>();
  const commands = new Map<string, any>();
  const statuses = new Map<string, string>();
  let footer: CodexFooter | undefined;
  const notices: string[] = [], entries: any[] = [];
  let busy!: () => boolean;
  const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
  let allowed = true, aborted = false, confirmations = 0;
  const active = ["read", "write", "bash", "edit"];
  const pi: any = {
    events: { emit(name: string, data: any) {
      if (name === "harness:codex") footer = data;
      else { busy = data.busy; data.bind(() => allowed); }
    } },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    on(name: string, fn: Function) { handlers.set(name, fn); },
    appendEntry(customType: string, data: object) {
      entries.push({ type: "custom", id: String(entries.length + 1), parentId: entries.at(-1)?.id ?? null, customType, data });
    },
    getActiveTools: () => active, getAllTools: () => active.map(name => ({ name, sourceInfo: { path: "builtin:" + name } })),
  };
  const model = { provider: "harness", id: "codex", api };
  const run = new AbortController();
  let key!: (data: string) => void;
  const action = "app.thinking.cycle";
  const previous = () => "Pi";
  const editor = {
    actionHandlers: new Map<string, Function>([[action, previous]]),
    onAction(action: string, handler: Function) { this.actionHandlers.set(action, handler); },
    isShowingAutocomplete: () => false,
  };
  const tui = { getFocusedComponent: (): unknown => editor, hasOverlay: () => false, requestRender() {} };
  let widget: any;
  const ctx: any = {
    cwd: process.cwd(), mode: "tui", hasUI: true, isProjectTrusted: () => true,
    ui: {
      notify(text: string) { notices.push(text); },
      setWidget(_: string, factory?: Function) {
        widget?.dispose();
        widget = factory?.(tui, { fg: (_: string, s: string) => s });
      },
      setStatus(id: string, text?: string) { if (text) statuses.set(id, text); else statuses.delete(id); },
      onTerminalInput(fn: typeof key) { key = fn; }, getEditorText: () => " typed ",
    }, model, modelRegistry: { find() {} },
    sessionManager: {
      getSessionId: () => "session", getSessionFile: () => undefined,
      getEntries: () => [...entries], getBranch: () => [...entries],
      getLeafId: () => entries.at(-1)?.id ?? null, getLeafEntry: () => entries.at(-1),
    },
    isIdle: () => !ctx.signal, hasPendingMessages: () => false, abort() { aborted = true; },
  };
  const take = admission(pi, data => data === "\r", async () => { confirmations++; return true; }, data => data === "esc", list);
  delete process.env.PI_THREADS_TOKEN;
  emit("session_start");
  const user = { role: "user", content: "typed", timestamp: 1 };
  const options = { signal: run.signal, sessionId: "session" };
  const request = (message = user, opts = options) => take(model as any, { messages: [message] } as any, opts);
  const input = () => { key("\r"); return emit("input", { text: "typed", source: "interactive" }); };
  async function arm(last: object = user) {
    await input();
    emit("before_agent_start", { messageType: "user", prompt: "typed" });
    ctx.signal = run.signal;
    emit("agent_start");
    emit("message_start", { message: user });
    emit("context_with_system", { messages: [last] });
  }
  function dispatch(text: string, typed = true) {
    if (typed) {
      const previous = ctx.ui.getEditorText;
      ctx.ui.getEditorText = () => text;
      key("\r");
      ctx.ui.getEditorText = previous;
    }
    const [name, ...rest] = text.slice(1).split(" ");
    return commands.get(name).handler(rest.join(" "), ctx);
  }
  return { input, user, options, request, run, ctx, arm, emit, key, disable() { allowed = false; },
    dispatch, entries, commands, notices, statuses, get footer() { return footer; }, busy: () => busy(),
    tui, editor, previous, cycle: () => editor.actionHandlers.get(action)!(), lookup: () => widget.render(80),
    get confirmations() { return confirmations; }, get aborted() { return aborted; } };
}

test("interactive startup arguments, non-submit keys and mismatches cannot use an editor grant", async () => {
  const h = setup();
  const attempt = (text = "typed") => h.emit("input", { text, source: "interactive" });
  assert.equal((await attempt()).action, "handled");
  h.key("x");
  assert.equal((await attempt()).action, "handled");
  h.key("\r");
  assert.equal((await attempt("other")).action, "handled");
  assert.equal((await attempt()).action, "handled");
  assert.equal(h.confirmations, 0);
});

test("Enter that changes a draft without submitting cannot arm or jam the next submission", async () => {
  const h = setup();
  let draft = "partial\\";
  h.ctx.ui.getEditorText = () => draft;
  h.key("\r");
  draft = "partial\n"; // Pi's backslash-Enter inserts a line break.
  await Promise.resolve();
  draft = "typed";
  assert.equal(h.key("\r"), undefined);
  draft = "";
  await Promise.resolve();
  await h.emit("input", { text: "typed", source: "interactive" });
  assert.equal(h.confirmations, 1);
  await h.emit("session_shutdown");
});

test("one exact, live message + run + session, exchanged synchronously once", async () => {
  const h = setup();
  await h.arm();
  assert.equal(h.request({ ...h.user }), undefined);
  assert.equal(h.request(h.user, { ...h.options, signal: new AbortController().signal }), undefined);
  assert.equal(h.request(h.user, { ...h.options, sessionId: "other" }), undefined);
  const claim = h.request();
  assert.equal(claim?.text, "typed");
  assert.equal(h.request(), undefined);
  await h.emit("model_select");
  assert.ok(claim?.signal.aborted && h.aborted);
});

test("custom normalized users, mismatched text, aborted runs and switches never authorize dispatch", async () => {
  for (const patch of [{ role: "custom" }, { timestamp: 2 }, { content: "transformed" }]) {
    const h = setup();
    const replacement = { ...h.user, ...patch };
    await h.arm(replacement);
    assert.equal(h.request(replacement), undefined);
  }
  for (const end of ["abort", "session_before_switch", "session_before_fork", "session_shutdown", "agent_settled"]) {
    const h = setup();
    await h.arm();
    if (end === "abort") h.run.abort();
    else await h.emit(end);
    assert.equal(h.request(), undefined);
  }
});

test("non-TUI, worker, consumed launch token and outstanding work fail before consent; no synthetic summaries", async () => {
  for (const mode of ["rpc", "print", "json"]) {
    const h = setup();
    h.ctx.mode = mode;
    assert.equal((await h.input()).action, "handled");
    assert.equal(h.confirmations, 0);
  }
  for (const issue of ["worker", "launch", "pending"]) {
    const h = setup(issue === "launch");
    if (issue === "worker") process.env.PI_SUBAGENT = "1";
    if (issue === "pending") h.disable();
    assert.equal((await h.input()).action, "handled");
    assert.equal(h.confirmations, 0);
  }
  const h = setup();
  assert.equal(h.emit("session_before_compact").cancel, true);
  assert.equal(h.emit("session_before_tree", { preparation: { userWantsSummary: true } }).cancel, true);
  assert.equal(h.emit("cache_warming_decision").action, "stop");
  h.ctx.model = { provider: "regular" };
  assert.equal(h.emit("session_before_compact"), undefined);
});

test("no command launches or mutations from startup, busy, untrusted or non-TUI calls, or after capturing a prompt", async () => {
  for (const issue of ["startup", "capture", "pending", "shell", "busy", "dialog", "untrusted", "offline", "rpc", "worker"]) {
    let probes = 0;
    const h = setup(false, async () => { probes++; return []; });
    if (issue === "capture") {
      h.key("\r");
      h.ctx.ui.getEditorText = () => "";
      await Promise.resolve();
    }
    if (issue === "pending") h.disable();
    if (issue === "shell") h.emit("user_bash");
    if (issue === "busy") h.ctx.signal = h.run.signal;
    if (issue === "dialog") h.emit("ui_prompt_start");
    if (issue === "untrusted") h.ctx.isProjectTrusted = () => false;
    if (issue === "offline") process.env.PI_OFFLINE = "1";
    if (issue === "rpc") h.ctx.mode = "rpc";
    if (issue === "worker") process.env.PI_SUBAGENT = "1";
    if (issue !== "startup") await h.cycle();
    for (const text of ["/fast on", "/fast off", "/harness settings", "/harness effort high", "/harness model x", "/harness reset"]) {
      await h.dispatch(text, issue !== "startup");
    }
    assert.equal(h.entries.length, 0, issue);
    assert.equal(h.confirmations, 0, issue);
    assert.equal(probes, 0, issue);
  }
});

test("only the unobstructed Codex editor cycles; restore Pi's handler unless another extension replaced it", async () => {
  const h = setup(false, async () => [{ model: "native", efforts: ["high", "persistent"], speeds: [] }]);
  const action = "app.thinking.cycle";
  h.tui.hasOverlay = () => true;
  await h.cycle();
  h.tui.hasOverlay = () => false;
  h.tui.getFocusedComponent = () => ({});
  await h.cycle();
  h.tui.getFocusedComponent = () => h.editor;
  h.editor.isShowingAutocomplete = () => true;
  await h.cycle();
  assert.equal(h.confirmations, 0);
  h.editor.isShowingAutocomplete = () => false;
  await h.cycle();
  assert.equal(h.footer?.identity, "Default (CDX) · high");
  h.cycle();
  h.cycle();
  assert.equal(h.entries.length, 3);
  assert.equal(h.confirmations, 1);
  assert.equal(h.footer?.identity, "Default (CDX) · high");
  assert.equal((await h.emit("input", { source: "interactive", text: "typed" })).action, "handled");
  assert.equal(h.confirmations, 1, "cycling doesn't arm a prompt");
  for (const model of [{ ...h.ctx.model, id: "claude" }, { ...h.ctx.model, provider: "openai-codex" }]) {
    h.ctx.model = model;
    assert.equal(h.cycle(), "Pi");
  }
  await h.emit("session_shutdown");
  assert.equal(h.editor.actionHandlers.get(action), h.previous);
  const replaced = setup();
  replaced.editor.onAction(action, () => "replacement");
  await replaced.emit("session_shutdown");
  assert.equal(replaced.cycle(), "replacement");
});

test("discovery cannot commit a cycle after cancelled lookup, branch or access changes", async () => {
  for (const reason of ["esc", "leaf", "access", "model"]) {
    const started = Promise.withResolvers<AbortSignal>();
    const done = Promise.withResolvers<void>();
    const h = setup(false, async (_, signal) => {
      started.resolve(signal);
      await done.promise;
      return [{ model: "native", efforts: ["high"], speeds: [] }];
    });
    const work = h.cycle();
    const signal = await started.promise;
    assert.ok(h.busy());
    assert.match(h.lookup()[0], /Esc cancels/);
    await h.cycle();
    assert.equal(h.confirmations, 1);
    if (reason === "esc") assert.deepEqual(h.key("esc"), { consume: true });
    if (reason === "leaf") h.ctx.sessionManager.getLeafId = () => "other";
    if (reason === "access") h.disable();
    if (reason === "model") await h.emit("model_select");
    if (reason === "esc" || reason === "model") assert.ok(signal.aborted);
    done.resolve();
    await work;
    assert.deepEqual(h.lookup(), []);
    assert.equal(h.busy(), false);
    assert.equal(h.entries.length, 0);
  }
});

test("a cancelled session transition retains the no-reroute guard before and after the input hook", async () => {
  for (const event of ["session_before_switch", "session_before_fork"]) {
    const h = setup();
    h.key("\r");
    h.ctx.ui.getEditorText = () => "";
    assert.equal(h.emit(event).cancel, true);
    h.ctx.model = { provider: "regular" };
    await h.emit("model_select");
    assert.equal((await h.emit("input", { source: "interactive", text: "typed" })).action, "handled");
    const prepared = setup();
    await prepared.input();
    assert.equal(prepared.emit(event).cancel, true);
    prepared.ctx.model = { provider: "regular" };
    await prepared.emit("model_select");
    prepared.emit("before_agent_start", { messageType: "user", prompt: "typed" });
    assert.equal(prepared.aborted, true);
  }
});

test("a buffered prompt cannot overtake an editor speed change awaiting command dispatch", async () => {
  const h = setup();
  let editor = "/fast off";
  h.ctx.ui.getEditorText = () => editor;
  h.key("\r");
  editor = "";
  await Promise.resolve();
  editor = "prompt";
  await h.cycle();
  assert.equal(h.confirmations, 0);
  assert.deepEqual(h.key("\r"), { consume: true });
  assert.ok(h.busy()); // exclude manager work even before command dispatch
  await h.dispatch("/fast off", false);
  assert.equal(h.footer?.identity, "Default (CDX)");
  assert.deepEqual(h.entries.at(-1).data.options, { speed: "standard" });
  assert.equal(h.key("\r"), undefined);
});

test("settings hold the native lock and revoke on an intervening change, even when the selector returns Apply", async () => {
  for (const issue of ["leaf", "session", "file", "cwd", "access", "trusted", "model", "shutdown", "fork", "switch"]) {
    const h = setup(false, async () => [{ model: "demo", efforts: [], speeds: ["standard"] }]);
    let calls = 0;
    h.ctx.ui.select = async (_: string, items: string[]) => {
      calls++;
      if (calls === 1) return items.find(v => v.startsWith("Speed"));
      if (calls === 2) return items.find(v => v.startsWith("Standard"));
      assert.equal(h.busy(), true);
      if (issue === "leaf") h.ctx.sessionManager.getLeafId = () => "other";
      if (issue === "cwd") h.ctx.cwd = "/";
      if (issue === "session") h.ctx.sessionManager.getSessionId = () => "other";
      if (issue === "file") h.ctx.sessionManager.getSessionFile = () => "elsewhere";
      if (issue === "access") h.disable();
      if (issue === "trusted") h.ctx.isProjectTrusted = () => false;
      if (issue === "model") {
        h.ctx.model = { provider: "other" };
        await h.emit("model_select");
      }
      if (issue === "shutdown") await h.emit("session_shutdown");
      if (issue === "fork" || issue === "switch") h.emit("session_before_" + issue);
      return items.find(v => v.startsWith("Apply"));
    };
    await h.dispatch("/harness settings");
    assert.equal(calls, 3, issue);
    assert.equal(h.entries.length, 0, issue);
    assert.equal(h.busy(), false);
    if (issue === "shutdown" || issue === "model") {
      assert.equal(h.statuses.size, 0);
      assert.equal(h.footer, undefined);
    }
  }
});

test("a catalog probe excludes manager work and concurrent commands; Esc and teardown cancel before releasing the lock", async () => {
  for (const reason of ["esc", "model_select", "session_shutdown"]) {
    const started = Promise.withResolvers<AbortSignal>();
    const done = Promise.withResolvers<[]>();
    const h = setup(false, async (_, signal) => { started.resolve(signal); return done.promise; });
    const work = h.dispatch("/harness settings");
    const signal = await started.promise;
    assert.equal(h.busy(), true);
    await h.dispatch("/fast on", false);
    assert.equal(h.confirmations, 1);
    assert.equal(h.emit("session_before_tree", { preparation: {} }).cancel, true);
    const cleanup = reason === "esc" ? h.key(reason) : h.emit(reason);
    assert.equal(signal.aborted, true);
    assert.equal(h.busy(), true);
    done.resolve([]);
    await Promise.all([work, cleanup]);
    assert.equal(h.statuses.has("harness"), false);
    assert.equal(h.busy(), false);
    assert.equal(h.entries.length, 0);
  }
});

test("Codex controls are quiet; live readback and progress cannot leak into a different model", async () => {
  const h = setup();
  await h.dispatch("/harness model chosen");
  await h.dispatch("/fast on");
  await h.dispatch("/fast on"); // unchanged
  await h.dispatch("/harness reset");
  await h.arm();
  const claim = h.request()!;
  claim.begin();
  claim.onCodexInfo({ model: "chosen", effort: "persistent" });
  claim.progress("Command 1 running");
  assert.equal(h.footer?.identity, "󱐋 chosen (CDX) · persistent");
  assert.equal(h.statuses.size, 0);
  assert.deepEqual(h.notices, []);
  await h.dispatch("/harness status");
  assert.match(h.notices.at(-1)!, /Busy[\s\S]*Fast requested[\s\S]*Command 1 running/);
  h.ctx.model = { provider: "other" };
  await h.emit("model_select");
  claim.onCodexInfo({ model: "late", last: 42, window: 100 });
  assert.equal(h.footer, undefined);
});

test("native settings are captured once, immutable at admission and cannot change between admission and dispatch", async () => {
  for (const race of [false, true]) {
    const h = setup();
    await h.dispatch("/fast on");
    assert.equal(h.footer?.identity, "󱐋 Default (CDX)");
    await h.arm();
    const claim = h.request()!;
    const before = h.entries.length;
    await h.dispatch("/fast off", false);
    assert.equal(h.entries.length, before);
    if (race) {
      h.entries.length = 0;
      assert.throws(() => claim.begin(), /settings changed/);
      assert.equal(h.entries.length, 0);
    } else {
      const admitted = claim.begin();
      assert.deepEqual(admitted.codex, { speed: "fast" });
      assert.equal(Object.isFrozen(admitted.codex), true);
    }
    await h.emit("agent_settled", { aborted: true });
    assert.equal(h.busy(), false);
  }
});
