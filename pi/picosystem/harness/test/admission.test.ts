import assert from "node:assert/strict";
import { test } from "node:test";
import { admission, api } from "../admission.ts";

function setup(launch = false) {
  for (const key of ["PI_THREADS_TOKEN", "PI_OFFLINE", "PI_SUBAGENT"]) delete process.env[key];
  if (launch) process.env.PI_THREADS_TOKEN = "fixture";
  const handlers = new Map<string, Function>();
  const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
  let allowed = true, aborted = false, confirmations = 0;
  const active = ["read", "write", "bash", "edit"];
  const pi: any = {
    events: { emit(_: string, link: any) { link.bind(() => allowed); } },
    registerCommand() {}, on(name: string, fn: Function) { handlers.set(name, fn); },
    getActiveTools: () => active, getAllTools: () => active.map(name => ({ name, sourceInfo: { path: "builtin:" + name } })),
  };
  const model = { provider: "harness", id: "codex", api };
  const run = new AbortController();
  let key!: (data: string) => void;
  const ctx: any = {
    cwd: process.cwd(), mode: "tui", hasUI: true, isProjectTrusted: () => true,
    ui: { notify() {}, onTerminalInput(fn: typeof key) { key = fn; }, getEditorText: () => " typed " }, model,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => undefined },
    isIdle: () => !ctx.signal, hasPendingMessages: () => false, abort() { aborted = true; },
  };
  const take = admission(pi, data => data === "\r", async () => { confirmations++; return true; });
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
  return { input, user, options, request, run, ctx, arm, emit, key, disable() { allowed = false; },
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
