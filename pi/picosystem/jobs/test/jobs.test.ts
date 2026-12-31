import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("condition timed out");
    await delay(10);
  }
}

// pi-check supplies the installed host. Use its actual loader, shell and event bus.
const installed = { skip: !process.env.PI_SDK };
async function setup(t: TestContext) {
  const cwd = temp(t);
  const { createEventBus, discoverAndLoadExtensions } = await import(process.env.PI_SDK!);
  const bus = createEventBus();
  const path = fileURLToPath(new URL("../index.ts", import.meta.url));
  const { extensions: [ext], errors, runtime } = await discoverAndLoadExtensions([path], cwd, cwd, bus);
  assert.deepEqual(errors, []);
  const events: (number | string)[] = [];
  const messages: any[] = [];
  const notices: string[] = [];
  const ui = {
    status: undefined as string | undefined,
    lines: [] as string[],
    notify(message: string) { notices.push(message); },
    setStatus(_key: string, value?: string) { ui.status = value; },
    setWidget(_key: string, factory?: Function) { ui.lines = factory?.().render(60) ?? []; },
  };
  const ctx = { cwd, mode: "tui", hasUI: true, isIdle: () => true, ui };
  runtime.getActiveTools = () => ["bash"];
  const tools = [{ name: "bash", sourceInfo: { path: "builtin:bash" } }];
  runtime.getAllTools = () => tools;
  let connection: any;
  bus.on("jobs:connect", (link: unknown) => { connection = link; });
  const entries: object[] = [];
  Object.assign(ctx, { sessionManager: { getEntries: () => entries } });
  for (const handler of ext.handlers.get("session_start")) await handler({}, ctx);
  runtime.getSettings = () => ({});
  runtime.sendMessage = (message: any, options: object) => {
    events.push(message.details.name);
    messages.push({ ...message, ...options });
  };
  bus.on("jobs:activity", ({ active }: { active: number }) => events.push(active));
  const shutdown = async () => {
    for (const handler of ext.handlers.get("session_shutdown")) await handler({ reason: "reload" }, ctx);
  };
  t.after(shutdown);
  return {
    events, messages, notices, ui, shutdown, tools, connection, ctx, entries,
    tree: () => ext.handlers.get("session_before_tree")[0]({}, ctx),
    command: (args: string) => ext.commands.get("jobs").handler(args, ctx),
    run: async (name: string, command: string, timeout?: number, signal?: AbortSignal) =>
      (await ext.tools.get("job").definition.execute("call", { name, command, timeout }, signal, undefined, ctx)).details.log,
  };
}

test("full private log, bounded failure, footer and result before drain", installed, async t => {
  const h = await setup(t);
  const path = await h.run("build", "for i in {1..300}; do echo line$i; done; echo problem >&2; exit 9");
  assert.match(h.ui.status!, /build · running/);
  await until(() => h.messages.length === 1);
  const [result] = h.messages;
  assert.equal(result.triggerTurn, true);
  assert.equal(result.deliverAs, "steer");
  assert.equal(result.details.exitCode, 9);
  assert.match(result.content, /failed .*exit 9/);
  assert.doesNotMatch(result.content, /line1\n/);
  assert.match(readFileSync(path, "utf8"), /line1\n/);
  assert.match(readFileSync(path, "utf8"), /problem/);
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.deepEqual(h.events, [1, "build", 0]);
  assert.equal(h.ui.status, undefined);
  await h.command("");
  assert.match(h.notices[0], /build · failed/);
  await assert.rejects(h.run("build", "true"), /already used/);
  await assert.rejects(h.run("all", "true"), /reserved/);
});

const childCommand = "sleep 60 & echo $!; wait";
async function child(path: string) {
  await until(() => /^\d+\n/.test(readFileSync(path, "utf8")));
  const pid = Number(readFileSync(path, "utf8").trim());
  return () => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
}

test("Esc leaves jobs and live logs alone; explicit cancel targets one or all", installed, async t => {
  const h = await setup(t);
  const turn = new AbortController();
  const log = await h.run("first", childCommand, undefined, turn.signal);
  const gone = await child(log);
  turn.abort();
  await h.run("second", "sleep 60");
  await h.command("log first");
  assert.match(h.ui.lines.join("\n"), /first · running.*\n\d+/);
  await h.command("hide");
  assert.deepEqual(h.ui.lines, []);
  await h.command("cancel all extra");
  assert.match(h.notices[0], /Usage/);
  assert.equal(gone(), false);
  await h.command("cancel first");
  await until(gone);
  await until(() => h.messages.length === 1);
  assert.match(h.ui.status!, /second · running/);
  await h.command("cancel all");
  await until(() => h.messages.length === 2);
  assert.deepEqual(h.events, [1, 2, "first", 1, "second", 0]);
  for (const m of h.messages) {
    assert.equal(m.triggerTurn, false);
    assert.equal(m.details.status, "cancelled");
  }
});

test("timeout stops descendants and resumes the model", installed, async t => {
  const h = await setup(t);
  const gone = await child(await h.run("slow", childCommand, 1));
  await until(() => h.messages.length === 1);
  await until(gone);
  assert.equal(h.messages[0].details.status, "timed out");
  assert.equal(h.messages[0].triggerTurn, true);
});

test("shutdown kills the group, drops results and removes logs", installed, async t => {
  const h = await setup(t);
  const path = await h.run("slow", childCommand);
  const gone = await child(path);
  await h.shutdown();
  await until(gone);
  assert.equal(existsSync(path), false);
  assert.equal(h.ui.status, undefined);
  assert.deepEqual(h.messages, []);
});

test("execution checks the real shell and thread ownership; delivery fences navigation", installed, async t => {
  const h = await setup(t);
  h.ctx.mode = "print";
  await assert.rejects(h.run("build", "true"), /interactive/);
  h.ctx.mode = "tui";
  h.tools[0].sourceInfo.path = "override";
  await assert.rejects(h.run("build", "true"), /built-in bash/);
  h.tools[0].sourceInfo.path = "builtin:bash";
  h.tools.push({ name: "thread_create", sourceInfo: { path: "threads" } });
  await assert.rejects(h.run("build", "true"), /standalone/);
  let standalone = false;
  h.connection.bind(() => standalone);
  await assert.rejects(h.run("build", "true"), /standalone/);
  standalone = true;
  await h.run("build", "true");
  assert.ok(h.connection.pending());
  await until(() => h.messages.length === 1);
  assert.deepEqual(h.tree(), { cancel: true });
  assert.ok(h.connection.pending());
  h.entries.push({ type: "custom_message", ...h.messages[0] });
  assert.equal(h.connection.pending(), false);
  assert.equal(h.tree(), undefined);
});
