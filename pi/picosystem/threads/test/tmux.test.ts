import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { alive, focus, here, launch, processIdentity, type Pane } from "../tmux.ts";

const tmuxTest = spawnSync("tmux", ["-V"]).status === 0 ? test : test.skip;

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${ready}`);
    await delay(20);
  }
}

function server(t: TestContext) {
  const root = realpathSync(mkdtempSync("/tmp/pi-threads-"));
  const socket = join(root, "test,socket");
  const env = { HOME: root, PATH: process.env.PATH, SHELL: "/bin/sh", TMUX_TMPDIR: root };
  const flags = ["-u", "-f", "/dev/null", "-S", socket];
  const tmux = (...args: string[]) => execFileSync("tmux", [...flags, ...args], {
    cwd: root, env, encoding: "utf8", timeout: 3000,
  }).trim();
  const original = process.env;
  const script = process.argv[1];
  t.after(() => {
    process.env = original;
    process.argv[1] = script;
    spawnSync("tmux", [...flags, "-N", "kill-server"], { env, timeout: 3000 });
    rmSync(root, { recursive: true, force: true });
  });
  const start = () => {
    tmux("new-session", "-ds", "other", "sleep", "60");
    const ids = tmux("new-session", "-ds", "parent", "-P", "-F", "#{pid} #{session_id} #{pane_id}", "sleep", "60");
    const [pid, session, pane] = ids.split(" ");
    return { TMUX: `${socket},${pid},${session.slice(1)}`, TMUX_PANE: pane };
  };
  process.env = { ...env, ...start(), PI_OFFLINE: "1" };
  const parent = here();
  assert.ok(parent);
  const active = () => tmux("display-message", "-pt", `${parent.session}:`, "#{pane_id}");
  return { root, tmux, parent, active, start };
}

tmuxTest("direct detached Node argv, launch-local environment, explicit focus", async t => {
  const { root, tmux, parent, active } = server(t);
  const cwd = join(root, "work ' $HOME #{pid} #S ## #() end;");
  const agentDir = join(root, "agent #{pid} ;");
  const file = join(agentDir, "saved ' #{session_id} $HOME.jsonl;");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  writeFileSync(file, "fixture");
  const cli = join(agentDir, "cli.js");
  writeFileSync(cli, `
    import { writeFileSync, renameSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { here, processIdentity } from ${JSON.stringify(new URL("../tmux.ts", import.meta.url).href)};
    const token = process.env.PI_THREADS_TOKEN;
    delete process.env.PI_THREADS_TOKEN; // startup handshake consumes it once
    const grandchild = execFileSync(process.execPath, ['-p', 'process.env.PI_THREADS_TOKEN'], { encoding: 'utf8' }).trim();
    const output = ${JSON.stringify(root)} + '/' + process.env.TMUX_PANE;
    writeFileSync(output + '.tmp', JSON.stringify({
      pane: here(), birth: processIdentity(process.pid), tty: process.stdin.isTTY && process.stdout.isTTY,
      argv: process.argv, cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
      offline: process.env.PI_OFFLINE, token, grandchild,
    }));
    renameSync(output + '.tmp', output);
    setTimeout(() => {}, 60000);
  `);
  process.argv[1] = join(root, "pi"); // managed Pi runs the release's node_modules/.bin/pi
  symlinkSync(cli, process.argv[1]);
  const spec = { cwd, agentDir, id: "fresh-id", file: null, token: "first" };
  const fresh = launch(parent, spec);
  const resumed = launch(parent, { ...spec, file, token: "second" });
  assert.notEqual(fresh.window, resumed.window);
  assert.equal(active(), parent.pane);
  for (const child of [fresh, resumed]) {
    assert.equal(child.server, parent.server);
    assert.equal(child.session, parent.session);
    assert.notEqual(child.window, parent.window);
    assert.equal(alive(child), true);
    const output = join(root, child.pane);
    await until(() => existsSync(output));
    const pid = Number(tmux("display-message", "-pt", child.pane, "#{pane_pid}"));
    const args = child === fresh ? ["--session-id", spec.id] : ["--session", file];
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
      pane: child, birth: processIdentity(pid), tty: true, argv: [process.execPath, cli, ...args],
      cwd, agentDir, offline: "1", token: child === fresh ? "first" : "second", grandchild: "undefined",
    });
  }
  assert.doesNotMatch(tmux("show-environment", "-t", parent.session), /PI_THREADS_TOKEN|PI_CODING_AGENT_DIR|PI_OFFLINE/);
  tmux("split-window", "-t", fresh.pane, "sleep", "60");
  tmux("select-window", "-t", parent.window);
  assert.equal(active(), parent.pane);
  focus(fresh);
  assert.equal(active(), fresh.pane);
  assert.deepEqual(here(), parent); // original pane, not whatever is selected now
  focus(resumed);
  assert.equal(active(), resumed.pane);
});

tmuxTest("actual pane membership, dead panes, reused indices and restarted server", async t => {
  const { tmux, parent, active, start } = server(t);
  const row = tmux("new-window", "-dP", "-t", `${parent.session}:7`, "-F", "#{window_id} #{pane_id} #{pane_pid}", "sleep", "60");
  const [window, pane, pid] = row.split(" ");
  const child: Pane = { ...parent, window, pane };
  assert.equal(alive(child), true);
  for (const stale of [{ ...child, window: parent.window }, { ...child, pane: parent.pane },
    { ...child, session: "$0" }, { ...child, server: child.server + "0" }]) {
    assert.equal(alive(stale), false);
    assert.throws(() => focus(stale));
    assert.equal(active(), parent.pane);
  }
  tmux("set-option", "-w", "-t", window, "remain-on-exit", "on");
  assert.match(pid, /^[1-9]\d*$/);
  process.kill(Number(pid), "SIGTERM");
  await until(() => tmux("display-message", "-pt", pane, "#{pane_dead}") === "1");
  assert.equal(alive(child), false);
  assert.throws(() => focus(child));
  tmux("new-window", "-dk", "-t", `${parent.session}:7`, "sleep", "60");
  assert.equal(alive(child), false);
  const serverPid = Number(tmux("display-message", "-p", "#{pid}"));
  tmux("kill-server");
  await until(() => processIdentity(serverPid) === null); // a stale socket may remain
  assert.equal(alive(parent), false);
  assert.equal(here(), undefined);
  const next = start();
  assert.equal(here(), undefined);
  Object.assign(process.env, next);
  assert.equal(here()?.pane, parent.pane);
  assert.notEqual(here()?.server, parent.server);
  assert.equal(alive(parent), false);
  assert.throws(() => focus(parent));
});

tmuxTest("no fallback to an unrelated pane, host routing or a missing path", t => {
  const { tmux, parent, root } = server(t);
  const spec = { cwd: root, agentDir: root, id: "test", file: null, token: "test-token" };
  process.argv[1] = join(root, "cli.js");
  writeFileSync(process.argv[1], "");
  assert.throws(() => launch({ ...parent, window: "@0" }, spec), /coordinator/);
  assert.throws(() => launch(parent, { ...spec, file: join(root, "missing") }));
  assert.throws(() => launch(parent, { ...spec, cwd: join(root, "missing") }));
  for (const [option, value] of [["@ros_container", "ubuntu-ros"], ["default-command", "custom-launcher"]]) {
    tmux("set-option", "-t", parent.session, option, value);
    assert.throws(() => launch(parent, spec), /routing/);
    tmux("set-option", "-ut", parent.session, option);
  }
  process.env.container = "podman";
  assert.throws(() => launch(parent, spec), /container/);
  assert.equal(tmux("list-windows", "-t", parent.session, "-F", "#{window_id}"), parent.window);
  process.env.TMUX_PANE = "%0";
  assert.equal(here(), undefined);
  delete process.env.TMUX;
  assert.equal(here(), undefined);
  assert.throws(() => launch(parent, spec));
});

test("birth is stable outside tmux; only confirmed death releases a PID", t => {
  const birth = processIdentity(process.pid);
  assert.ok(birth && birth !== String(process.pid));
  assert.equal(processIdentity(process.pid), birth);
  for (const invalid of [NaN, 0, -1, 1.1, 2 ** 32]) assert.throws(() => processIdentity(invalid));
  const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 2000 });
  assert.equal(dead.status, 0);
  assert.equal(processIdentity(dead.pid), null);
  const probe = t.mock.method(process, "kill", () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  try { assert.throws(() => processIdentity(dead.pid)); } finally { probe.mock.restore(); }
});
