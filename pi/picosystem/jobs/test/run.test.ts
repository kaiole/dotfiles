import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { jobShell, plain, start, summary, tail } from "../run.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("tails are bounded by bytes and lines even after UTF-8 decoding", t => {
  const path = join(temp(t), "log");
  writeFileSync(path, "中".repeat(5000) + "\x1b[31mend\x1b[0m\n");
  const text = tail(path);
  assert.match(text, /^\[earlier output omitted\]\n中+end$/);
  assert.ok(Buffer.byteLength(text.split("\n")[1]) <= 8192);
  writeFileSync(path, Buffer.alloc(8192, 0xff));
  assert.equal(tail(path), "[earlier output omitted]\n" + "\ufffd".repeat(Math.floor(8192 / 3)));
  writeFileSync(path, Buffer.alloc(10000, 0x80));
  assert.equal(tail(path), "[earlier output omitted]\n" + "\ufffd".repeat(Math.floor(8192 / 3)));
  writeFileSync(path, "1\r\n2\r3\r\n");
  assert.equal(tail(path, 2), "[earlier output omitted]\n2\n3");
  writeFileSync(path, "");
  assert.equal(tail(path), "");
  assert.match(tail(path + "-missing"), /unavailable/);
});

test("terminal escapes, cursor markers, bidi and stray controls cannot reach the display", () => {
  const link = "\x1b]8;;https://example.org\x1b\\link\x1b]8;;\x1b\\";
  assert.equal(plain(`${link}\x1b_pi:c\x07\x1bPpayload\x1b\\\x9b31m!\x1b[0m`), "link!");
  assert.equal(plain("a\x00\x08\x7f\x90\u202e\u2066\ufff9\t🌐\r\nb\x1b"), "a\t🌐\nb");
  assert.equal(plain("\x1b_pi:fc\x07A\x1b_pi:/fc\x07\x1b_pi:redraw\x07\u{f0000}B\u{f0001}\x9d52;c;clip\x9c"), "AB");
});

test("logs are exclusive, private and byte-for-byte complete even across split characters", async t => {
  const cwd = temp(t);
  const log = join(cwd, "log");
  const raw = Buffer.from("中\x1b[31mred\x1b[0m\n");
  let write!: (chunk: Buffer) => void;
  const job = start({ async exec(command, dir, { onData }) {
    assert.equal(command, "build");
    assert.equal(dir, cwd);
    write = onData;
    onData(raw.subarray(0, 1));
    onData(raw.subarray(1));
    return { exitCode: 0 };
  } }, cwd, "build", "compile", log);
  assert.match(summary(job), /^compile · running/);
  await job.done;
  assert.match(summary(job), /^compile · completed · \d+s · exit 0$/);
  assert.equal(statSync(log).mode & 0o777, 0o600);
  assert.throws(() => start({ exec: async () => ({ exitCode: 0 }) }, cwd, "cmd", "dup", log), { code: "EEXIST" });
  write(Buffer.from("late output"));
  assert.equal(job.controller.signal.aborted, false);
  assert.deepEqual(readFileSync(log), raw);
  assert.equal(tail(log), "中red");
  assert.match(tail(cwd), /unavailable/);
});

test("non-zero or missing exit status and launch errors are failures", async t => {
  const cwd = temp(t);
  const exited = start({ exec: async () => ({ exitCode: 9 }) }, cwd, "cmd", "exit", join(cwd, "log1"));
  await exited.done;
  assert.match(summary(exited), /^exit · failed · \d+s · exit 9$/);
  const missing = start({ exec: async () => ({ exitCode: null }) }, cwd, "cmd", "no-code", join(cwd, "log2"));
  await missing.done;
  assert.equal(missing.result?.status, "failed");
  assert.match(missing.result?.error!, /without an exit code/);
  const failed = start({ exec() { throw Error("\x1b[31mno shell\x1b[0m"); } }, cwd, "cmd", "no-shell", join(cwd, "log3"));
  await failed.done;
  assert.equal(failed.result?.status, "failed");
  assert.equal(failed.result?.error, "Error: no shell");
});

test("immediate cancellation prevents launch; overflowing timeouts never start a job", async t => {
  const cwd = temp(t);
  const log = join(cwd, "log");
  let launched = false;
  const shell = { async exec() { launched = true; return { exitCode: 0 }; } };
  assert.throws(() => start(shell, cwd, "cmd", "slow", log, 2147484), /timeout/);
  const job = start(shell, cwd, "cmd", "slow", log);
  job.controller.abort();
  await job.done;
  assert.equal(launched, false);
  assert.equal(job.result?.status, "cancelled");
});

for (const status of ["cancelled", "timed out"]) {
  test(`${status}: abort the shell, stop logging and wait for cleanup`, { timeout: 5000 }, async t => {
    const cwd = temp(t);
    let cleaned = false;
    const job = start({ async exec(_command, _dir, { signal, onData }) {
      onData(Buffer.from("started"));
      await once(signal!, "abort");
      onData(Buffer.from("too late"));
      await delay(1);
      cleaned = true;
      throw Error("aborted");
    } }, cwd, "cmd", "slow", join(cwd, "log"), status === "timed out" ? 0.02 : undefined);
    await Promise.resolve(); // let the shell install its abort handler
    assert.equal(tail(job.log), "started");
    if (status === "cancelled") job.controller.abort("cancelled");
    await job.done;
    assert.equal(cleaned, true);
    assert.equal(job.result?.status, status);
    assert.equal(job.result?.error, undefined);
    assert.equal(tail(job.log), "started");
  });
}

const resolveShell = (shell = "/bin/bash") => ({ shell, args: ["-c"] });

test("Pi's selected shell receives the exact command with prefix, cwd, managed PATH and no stdin", async t => {
  const cwd = temp(t);
  const wrapper = join(cwd, "custom shell");
  writeFileSync(wrapper, '#!/bin/sh\nexport JOB_SHELL=custom\nexec /bin/bash "$@"\n', { mode: 0o700 });
  const shell = jobShell({
    shellPath: `~/${relative(homedir(), wrapper)}`,
    shellCommandPrefix: "shopt -s expand_aliases\nalias show='echo prefix'",
  }, resolveShell, cwd);
  const job = start(shell, cwd, `
    if read -r unexpected; then exit 1; fi
    test -f 'custom shell' || exit 2
    show "$JOB_SHELL" '", $literal'
    echo "\${PATH%%:*}" >&2
    echo end
  `, "shell", join(cwd, "log"));
  await job.done;
  assert.equal(job.result?.status, "completed");
  assert.equal(readFileSync(job.log, "utf8"), `prefix custom ", $literal\n${join(cwd, "bin")}\nend\n`);
});

test("a missing cwd fails without launch; a signalled shell reports 128 + signal", async t => {
  const cwd = temp(t);
  const shell = jobShell({}, resolveShell, cwd);
  const missing = start(shell, join(cwd, "missing"), "true", "bad", join(cwd, "bad"));
  await missing.done;
  assert.equal(missing.result?.status, "failed");
  assert.match(missing.result?.error!, /ENOENT/);
  const killed = start(shell, cwd, "kill -TERM $$", "term", join(cwd, "term"));
  await killed.done;
  assert.equal(killed.result?.status, "failed");
  assert.equal(killed.result?.exitCode, 143);
});

// Capture a real shell, child and grandchild before releasing the foreground
// command. Nothing here relies on stdio handles for process liveness.
const tree = `
  trap '' TERM HUP
  /bin/sh -c 'sleep 15 & echo "$$ $!" > children; wait' </dev/null >/dev/null 2>&1 &
  while [ ! -s children ]; do sleep 0.01; done
  echo $$ > leader
`;

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail("condition timed out");
    await delay(10);
  }
}

async function pids(cwd: string) {
  await until(() => existsSync(join(cwd, "leader")) && statSync(join(cwd, "leader")).size > 0);
  return ["leader", "children"].flatMap(file => readFileSync(join(cwd, file), "utf8").trim().split(" ").map(Number));
}

function gone(pid: number) {
  assert.ok(pid > 1);
  try {
    process.kill(pid, 0);
    // Some container init processes leave dead grandchildren unreaped.
    return process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) { return ["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code!); }
}

for (const status of ["completed", "failed", "cancelled", "timed out"]) {
  test(`${status}: no redirected child or grandchild survives`, { timeout: 8000 }, async t => {
    const cwd = temp(t);
    const code = status === "completed" ? 0 : status === "failed" ? 9 : undefined;
    const script = tree + (code === undefined ? "wait" : `exit ${code}`);
    const job = start(jobShell({}, resolveShell, cwd), cwd, script, "test", join(cwd, "log"), status === "timed out" ? 1 : undefined);
    t.after(() => job.controller.abort());
    const group = await pids(cwd);
    if (code === undefined) assert.ok(group.every(pid => !gone(pid)));
    if (status === "cancelled") job.controller.abort("cancelled");
    await job.done;
    assert.equal(job.result?.status, status);
    assert.equal(job.result?.exitCode, code);
    await until(() => group.every(gone));
  });
}

test("shutdown stops a running group and cancels a spawn before the gate opens", async t => {
  const cwd = temp(t);
  const shell = jobShell({}, resolveShell, cwd);
  const running = start(shell, cwd, tree + "wait", "running", join(cwd, "running"));
  t.after(() => running.controller.abort());
  const group = await pids(cwd);
  const starting = start(shell, cwd, "echo started > unexpected", "starting", join(cwd, "starting"));
  await Promise.resolve(); // Spawn requested, still waiting for the spawn event.
  const jobs = [running, starting];
  for (const job of jobs) job.controller.abort("cancelled");
  await Promise.all(jobs.map(job => job.done));
  assert.ok(jobs.every(job => job.result?.status === "cancelled"));
  assert.equal(existsSync(join(cwd, "unexpected")), false);
  await until(() => group.every(gone));
});

test("process substitutions can flush but a background writer cannot pin a completed job", { timeout: 5000 }, async t => {
  const cwd = temp(t);
  const shell = jobShell({}, resolveShell, cwd);
  const flush = start(shell, cwd, 'echo data > >(sleep 0.02; read -r line; echo "$line")', "flush", join(cwd, "flush"));
  await flush.done;
  assert.equal(tail(flush.log), "data");
  const script = '(for i in {1..500}; do echo output; sleep 0.02; done) & echo $! > writer';
  const job = start(shell, cwd, script, "open", join(cwd, "log"));
  await job.done;
  assert.equal(job.result?.status, "completed");
  assert.match(tail(job.log), /output/);
  await until(() => gone(Number(readFileSync(join(cwd, "writer"), "utf8"))));
});

test("SIGKILL of the owning process stops a detached job without a shutdown hook", { timeout: 10000 }, async t => {
  const cwd = temp(t);
  const module = new URL("../run.ts", import.meta.url).href;
  const owner = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { jobShell, start } from ${JSON.stringify(module)};
    const shell = jobShell({}, () => ({ shell: '/bin/bash', args: ['-c'] }), process.cwd());
    await start(shell, process.cwd(), ${JSON.stringify(tree + "wait")}, 'test', 'log').done;
  `], { cwd, stdio: "ignore" });
  t.after(() => { owner.kill("SIGKILL"); });
  const group = await pids(cwd);
  assert.ok(group.every(pid => !gone(pid)));
  const exit = once(owner, "exit");
  assert.ok(owner.kill("SIGKILL"));
  await exit;
  await until(() => group.every(gone));
});
