import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import extension from "../index.ts";

// Stub only the CLI boundary; the command itself is tested in scripts/notifi.
const root = mkdtempSync(join(tmpdir(), "pi-notifi-test-"));
const log = join(root, "calls.log");
writeFileSync(join(root, "notifi"), `#!/bin/sh
if [ "$5" = attention ]; then /bin/sleep 0.03; fi
echo "$*" >> "${log}"
if [ "$NOTIFI_TEST_FAIL" = "$1" ]; then echo "notify-send is missing" >&2; exit 1; fi
case "$1" in show) echo sent ;; status) echo allowed ;; esac
`, { mode: 0o755 });
process.env.PATH = root;
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const start = "start --app pi";
const dismiss = "dismiss --app pi";
const show = (event: string) => `show --app pi --event ${event} -v`;

function harness(entries: unknown[] = []) {
	const hooks = new EventEmitter();
	const bus = new EventEmitter();
	let command!: (args: string, ctx: unknown) => Promise<void>;
	const ui: string[] = [];
	const ctx = {
		hasUI: true,
		idle: true,
		isIdle: () => ctx.idle,
		ui: { notify: (message: string) => ui.push(message) },
		sessionManager: { getEntries: () => entries },
	};
	extension({
		on: hooks.on.bind(hooks),
		events: { on(name: string, handler: (data: unknown) => void) {
			bus.on(name, handler);
			return () => bus.off(name, handler);
		} },
		registerCommand: (_name: string, options: { handler: typeof command }) => (command = options.handler),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
	} as never);
	const fire = async (name: string, event: unknown = {}) => {
		for (const handler of hooks.listeners(name)) await handler(event, ctx);
	};
	return {
		ui, ctx, fire,
		workers: (active: number, queued = 0) => bus.emit("delegate:activity", { active, queued }),
		jobs: (active: number) => bus.emit("jobs:activity", { active }),
		thread: (data: unknown) => bus.emit("threads:activity", data),
		end: (stopReason = "stop") => fire("agent_end", { messages: [{ role: "assistant", stopReason }] }),
		command: (args: string) => command(args, ctx),
	};
}

afterEach(() => {
	rmSync(log, { force: true });
	delete process.env.NOTIFI_TEST_FAIL;
});
after(() => rmSync(root, { recursive: true, force: true }));

test("retries, compaction and queued continuations publish only the final outcome", async () => {
	const h = harness();
	await h.fire("session_before_compact", { reason: "threshold" });
	await h.fire("session_compact");
	await h.fire("agent_start");
	await h.end("error");
	await h.fire("session_before_compact", { reason: "overflow" });
	await h.fire("session_compact");
	await h.fire("agent_start");
	await h.end();
	await h.fire("agent_start");
	await h.end();
	assert.deepEqual(calls(), [start]);
	await h.fire("agent_settled");
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, show("finished")]);
});

test("failed recovery, truncation and Esc during backoff are not success", async () => {
	const h = harness();
	for (const reason of ["error", "length", "aborted", "error"]) {
		await h.fire("agent_start");
		await h.end(reason);
		await h.fire("session_before_compact", { reason: "overflow" });
		await h.fire("session_compact_failed");
		await h.fire("agent_settled", { aborted: calls().length === 7 });
	}
	assert.deepEqual(calls(), [start, show("error"), start, show("error"), start, show("aborted"), start, show("aborted")]);
});

test("one attention per blocking span, not idle pickers; slow show cannot overtake start or dismiss", async () => {
	const h = harness();
	await h.fire("ui_prompt_start");
	await h.fire("ui_prompt_end");
	await h.fire("agent_start");
	void h.fire("ui_prompt_start");
	void h.fire("ui_prompt_start");
	void h.fire("ui_prompt_end");
	await h.end();
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, show("attention"), start, show("finished")]);
	await h.fire("agent_start");
	void h.fire("ui_prompt_start");
	await h.fire("session_shutdown", { reason: "reload" });
	await h.fire("ui_prompt_end");
	await h.fire("agent_settled");
	await h.fire("session_shutdown");
	assert.deepEqual(calls().slice(4), [start, show("attention"), dismiss]);
});

test("reload keeps the last stop across fresh runtimes until quit", async () => {
	const h = harness();
	await h.fire("agent_start");
	await h.end();
	await h.fire("agent_settled");
	await h.fire("session_shutdown", { reason: "reload" });
	const reloaded = harness();
	await reloaded.fire("session_start", { reason: "reload" });
	await reloaded.fire("session_shutdown", { reason: "reload" });
	assert.deepEqual(calls(), [start, show("finished")]);
	const last = harness();
	await last.fire("session_start", { reason: "reload" });
	await last.fire("session_shutdown", { reason: "quit" });
	assert.deepEqual(calls(), [start, show("finished"), dismiss]);
});

test("quiet thread stops dismiss only success, not prompts, errors, interrupts or later runs", async () => {
	const h = harness();
	await h.fire("agent_start");
	h.thread({ quiet: true });
	await h.fire("ui_prompt_start", { kind: "input" });
	await h.fire("ui_prompt_end");
	await h.end("toolUse");
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, show("attention"), start, dismiss]);
	for (const outcome of ["error", "aborted", "finished"]) {
		await h.fire("agent_start");
		await h.end(outcome === "error" ? "error" : "stop");
		h.thread({ quiet: true }); // agent_before_settle
		if (outcome === "finished") h.thread({ quiet: false });
		await h.fire("agent_settled", { aborted: outcome === "aborted" });
		assert.equal(calls().at(-1), show(outcome));
	}
	const beforeContinuation = calls().length;
	await h.fire("agent_start");
	h.thread({ quiet: true });
	await h.end();
	await h.fire("agent_start"); // continuation without settlement
	await h.end();
	await h.fire("agent_settled");
	assert.deepEqual(calls().slice(beforeContinuation), [start, show("finished")]);
});

test("a failed report or unclassified thread stop isn't a successful finish", async () => {
	const h = harness();
	await h.fire("agent_start");
	await h.end("stop");
	h.thread({ quiet: false, fault: true });
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, show("error")]);
});

test("a quiet thread waits for local workers, then dismisses only if no result starts a turn", async () => {
	const h = harness();
	for (const idle of [true, false]) {
		await h.fire("agent_start");
		h.workers(0, 1);
		await h.end();
		h.thread({ quiet: true });
		await h.fire("agent_settled");
		assert.equal(calls().at(-1), start);
		h.workers(0);
		h.ctx.idle = idle;
		await tick();
	}
	await h.fire("agent_start");
	await h.end();
	h.ctx.idle = true;
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, dismiss, start, show("finished")]);
});

test("idle thread alerts survive startup order and reload but never replace work", async () => {
	const h = harness();
	h.thread({ alert: "attention" });
	await h.fire("session_start");
	assert.deepEqual(calls(), [show("attention")]);
	await h.fire("agent_start");
	h.thread({ alert: "error" }); // Not a stop while work is running.
	await h.end();
	h.thread({ quiet: true });
	await h.fire("agent_settled");
	h.thread({ alert: "error" });
	await h.fire("session_shutdown", { reason: "reload" });
	assert.equal(h.thread({ alert: "attention" }), false);
	assert.deepEqual(calls(), [show("attention"), start, dismiss, show("error")]);
});

test("idle thread alerts honor saved preferences and UI availability", async () => {
	const h = harness([{ type: "custom", customType: "notifi-state", data: { enabled: false } }]);
	h.thread({ alert: "error" });
	await h.fire("session_start");
	await h.command("on");
	h.ctx.hasUI = false;
	h.thread({ alert: "attention" });
	await h.fire("session_shutdown", { reason: "reload" });
	assert.deepEqual(calls(), []);
});

test("worker drain waits for result delivery, including a slow before_agent_start", async () => {
	const h = harness();
	await h.fire("agent_start");
	h.workers(1, 1);
	await h.end();
	await h.fire("agent_settled");
	h.workers(0, 1);
	await tick();
	h.workers(0);
	await Promise.resolve(); // Delegate's result callback starts a custom message.
	h.ctx.idle = false;
	await tick();
	await h.fire("agent_start");
	await h.end("error");
	h.ctx.idle = true;
	await h.fire("agent_settled");
	assert.deepEqual(calls(), [start, show("error")]);
});

test("jobs and workers drain independently even after an interrupted turn", async () => {
	const h = harness();
	await h.fire("agent_start");
	h.jobs(2);
	h.workers(1);
	await h.fire("agent_settled", { aborted: true });
	h.workers(0);
	await tick();
	h.jobs(1);
	await tick();
	await h.fire("agent_start");
	h.workers(1);
	h.jobs(0);
	await tick();
	await h.end();
	await h.fire("agent_settled");
	h.workers(0);
	await tick();
	await h.fire("session_shutdown");
	assert.deepEqual(calls(), [start, show("finished"), dismiss]);
});

test("a cancelled worker without a new turn drains; shutdown cancels a pending drain", async () => {
	const h = harness();
	for (const quit of [false, true]) {
		await h.fire("agent_start");
		h.workers(1);
		await h.fire("agent_settled", { aborted: true });
		h.workers(0);
		if (quit) await h.fire("session_shutdown");
		else for (let i = 0; i < 100 && calls().length < 2; i++) await delay(10);
	}
	await tick();
	assert.deepEqual(calls(), [start, show("aborted"), start, dismiss]);
});

test("headless and disabled runs only dismiss; a saved preference can be re-enabled mid-run", async () => {
	const entries: unknown[] = [];
	const h = harness(entries);
	h.ctx.hasUI = false;
	await h.fire("agent_start");
	await h.end();
	await h.fire("agent_settled");
	h.ctx.hasUI = true;
	await h.command("off");
	const resumed = harness(entries);
	await resumed.fire("session_start");
	await resumed.fire("agent_start");
	await resumed.fire("ui_prompt_start");
	assert.deepEqual(calls(), [dismiss, dismiss, dismiss]);
	await resumed.command("on");
	await resumed.fire("ui_prompt_end");
	await resumed.end();
	await resumed.fire("agent_settled");
	assert.deepEqual(calls().slice(3), [show("attention"), start, show("finished")]);
});

test("/notifi test forces a notification and /notifi status reports delivery", async () => {
	const h = harness();
	await h.command("test");
	await h.command("");
	assert.deepEqual(calls(), [`${show("finished")} --force`, "status"]);
	assert.deepEqual(h.ui, ["notifi test: sent", "notifi is enabled; desktop delivery allowed"]);
});

test("a failing command warns without blocking cleanup", async () => {
	process.env.NOTIFI_TEST_FAIL = "show";
	const h = harness();
	await h.fire("agent_start");
	await h.end();
	await h.fire("agent_settled");
	await h.fire("session_shutdown");
	assert.deepEqual(h.ui, ["notifi failed: notify-send is missing"]);
	assert.deepEqual(calls(), [start, show("finished"), dismiss]);
});
