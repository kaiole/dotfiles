import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eventually, stubs } from "./stubs.ts";

// Optional smoke test with the installed Pi loader, event bus and prompt wrapper.
// No model, user configuration, system inhibitor or real notification command.
test("Pi runtime: prompts, workers, quiet threads, idle alerts and reload", { skip: !process.env.PI_SDK }, async () => {
	const { root, locks } = stubs();
	process.env.TMUX_PANE = "%1"; // Exercise TUI registration even outside tmux.
	const log = join(root, "calls.log");
	writeFileSync(join(root, "notifi"), `#!/bin/sh\necho "$1 $5" >> "${log}"\n`, { mode: 0o755 });
	const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(s => s.trim()) : [];
	const { createEventBus, discoverAndLoadExtensions, ExtensionRunner, SessionManager } = await import(process.env.PI_SDK!);
	const bus = createEventBus();
	const paths = ["notifi", "woke"].map(name => fileURLToPath(new URL(`../../${name}/index.ts`, import.meta.url)));
	const { extensions, errors, runtime } = await discoverAndLoadExtensions(paths, root, root, bus);
	assert.deepEqual(errors, []);
	const runner = new ExtensionRunner(extensions, runtime, root, SessionManager.inMemory(root));
	const failures: unknown[] = [];
	runner.onError((error: unknown) => failures.push(error));
	const question = Promise.withResolvers<boolean>();
	const input = Promise.withResolvers<string>();
	runner.setUIContext({
		confirm: () => question.promise, input: () => input.promise, notify: (s: string) => failures.push(s),
	}, "tui");
	try {
		await runner.emit({ type: "session_start", reason: "startup" });
		await runner.emit({ type: "agent_start" });
		assert.equal(locks().length, 1);
		const answer = runner.getUIContext().confirm("Continue?", "");
		await eventually(() => locks().length === 0 && calls().at(-1) === "show attention");
		question.resolve(true);
		await answer;
		await eventually(() => locks().length === 1 && calls().at(-1) === "start");
		bus.emit("delegate:activity", { active: 1, queued: 0 });
		await runner.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
		await runner.emit({ type: "agent_settled", aborted: false });
		assert.equal(locks().length, 1);
		bus.emit("delegate:activity", { active: 0, queued: 0 });
		await runner.emit({ type: "agent_start" });
		await runner.emit({ type: "agent_settled", aborted: true });
		await eventually(() => locks().length === 0 && calls().at(-1) === "show aborted");

		await runner.emit({ type: "agent_start" });
		bus.emit("threads:activity", { quiet: true });
		assert.equal(locks().length, 1);
		const decision = runner.getUIContext().input("How should I proceed?");
		await eventually(() => locks().length === 0 && calls().at(-1) === "show attention");
		input.resolve("Continue");
		await decision;
		await eventually(() => locks().length === 1 && calls().at(-1) === "start");
		await runner.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "toolUse" }] });
		await runner.emit({ type: "agent_settled", aborted: false });
		await eventually(() => locks().length === 0 && calls().at(-1) === "dismiss");
		bus.emit("threads:activity", { alert: "attention" });
		await eventually(() => calls().at(-1) === "show attention");
		assert.equal(locks().length, 0);
	} finally {
		await runner.emit({ type: "session_shutdown", reason: "reload" });
	}
	assert.deepEqual(failures, []);
	assert.deepEqual(calls(), [
		"register-pi", "start", "show attention", "start", "show aborted",
		"start", "show attention", "start", "dismiss", "show attention",
	]);
});
