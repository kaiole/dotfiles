import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import woke from "../index.ts";
import { IdleInhibitor } from "../inhibitor.ts";
import { eventually, stubs } from "./stubs.ts";

const fake = process.platform === "linux" && process.env.WOKE_TEST_SYSTEMD === "1" ? undefined : stubs();
function locks(): number {
	if (fake) return fake.locks().length;
	return execFileSync("systemd-inhibit", ["--list", "--no-pager", "--no-legend"], { encoding: "utf8" })
		.split("\n").filter(line => /^woke\s/.test(line)).length;
}

test("independent holders and idempotent release", async () => {
	const base = locks();
	const errors: string[] = [];
	const a = new IdleInhibitor(e => errors.push(e), "linux");
	const b = new IdleInhibitor(e => errors.push(e), fake ? "darwin" : "linux");
	try {
		await Promise.all([a.acquire(), a.acquire(), b.acquire()]);
		assert.equal(a.active, true);
		assert.equal(locks(), base + 2);
		if (fake) assert.match(fake.locks().join(), /lock-systemd-inhibit/);
		a.release(); a.release();
		await eventually(() => locks() === base + 1);
		if (fake) assert.match(fake.locks()[0], /lock-caffeinate/);
		assert.equal(b.active, true);
	} finally { a.release(); b.release(); }
	await eventually(() => locks() === base);
	assert.deepEqual(errors, []);
});

test("retry spans, input prompts, compaction, workers and shutdown", async () => {
	const base = locks();
	const handlers = new Map<string, Function>();
	let idle = false;
	const events = new Map<string, Function>();
	const activity = (counts: object) => events.get("delegate:activity")!(counts);
	const jobs = (active: number) => events.get("jobs:activity")!({ active });
	const warnings: string[] = [];
	const ctx = { isIdle: () => idle, hasUI: true, ui: { notify: (s: string) => warnings.push(s) } };
	woke({
		on: (name: string, handler: Function) => handlers.set(name, handler),
		registerCommand() {},
		events: { on(name: string, handler: Function) {
			events.set(name, handler);
			return () => events.delete(name);
		} },
	} as never);
	const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
	try {
		await emit("agent_start");
		assert.equal(locks(), base + 1);
		await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
		assert.equal(locks(), base + 1);
		await emit("agent_start");
		await emit("ui_prompt_start");
		await eventually(() => locks() === base);
		await emit("ui_prompt_end");
		await eventually(() => locks() === base + 1);
		activity({ active: 0, queued: 1 });
		jobs(2);
		idle = true;
		await emit("agent_settled");
		assert.equal(locks(), base + 1);
		activity({ active: 0, queued: 0 });
		await tick();
		jobs(1);
		await tick();
		assert.equal(locks(), base + 1);
		jobs(0);
		idle = false; // A background result started another run.
		await tick();
		assert.equal(locks(), base + 1);
		await emit("agent_start");
		idle = true;
		await emit("agent_settled", { aborted: true });
		await eventually(() => locks() === base);
		for (const outcome of ["session_compact", "session_compact_failed"]) {
			await emit("session_before_compact", { reason: "manual" });
			assert.equal(locks(), base + 1);
			await emit(outcome);
			await eventually(() => locks() === base);
		}
		await emit("agent_start");
		activity({ active: 1, queued: 0 });
		jobs(1);
		jobs(0);
		await tick();
		await emit("ui_prompt_start");
		assert.equal(locks(), base + 1); // A blocked parent doesn't pause its workers.
		activity({ active: 0, queued: 0 });
		await eventually(() => locks() === base);
		await emit("ui_prompt_end");
		await emit("session_shutdown", { reason: "reload" });
		assert.equal(events.size, 0);
		await emit("ui_prompt_end");
		await emit("agent_start");
		await eventually(() => locks() === base);
	} finally { await emit("session_shutdown"); }
	assert.deepEqual(warnings, []);
});

test("SIGKILL of the owning process releases its lock", async () => {
	const base = locks();
	const url = new URL("../inhibitor.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--input-type=module", "-e", `
		import { IdleInhibitor } from ${JSON.stringify(url)};
		const lock = new IdleInhibitor(e => { console.error(e); process.exit(1); });
		await lock.acquire();
		console.log('ready');
	`], { stdio: ["ignore", "pipe", "pipe"] });
	try {
		await Promise.race([once(child.stdout, "data"), delay(5000, null, { ref: false }).then(() => { throw Error("child not ready"); })]);
		assert.equal(locks(), base + 1);
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
		await eventually(() => locks() === base);
	} finally { child.kill("SIGKILL"); }
});

test("missing inhibitor reports failure once without throwing", async () => {
	const previous = process.env.PATH;
	const errors: string[] = [];
	const lock = new IdleInhibitor(e => errors.push(e));
	try {
		process.env.PATH = "/nonexistent-woke-test";
		await lock.acquire();
		assert.equal(lock.active, false);
		assert.equal(errors.length, 1);
	} finally { process.env.PATH = previous; lock.release(); }
});
