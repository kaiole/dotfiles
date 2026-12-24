import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import devMemory from "../index.ts";

const listed = ["z-project/audio-engine", "cfc/audio-engine", "dotfiles/skills/sync"];
const file = { value: "@audio-engine", label: "audio-engine", trigger: "@" };
const success = (entries: unknown = listed) => ({ code: 0, stdout: JSON.stringify(entries), stderr: "" });

function fixture(t: TestContext, project = "cfc", mode: ExtensionContext["mode"] = "tui") {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ideas-")));
	const cwd = join(home, project);
	mkdirSync(cwd, { recursive: true });
	const previousHome = process.env.HOME;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.HOME = home;
	process.env.PI_OFFLINE = "1";
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previousOffline;
		rmSync(home, { recursive: true, force: true });
	});

	let respond = async (): Promise<{ code: number; stdout: string; stderr: string; truncated?: boolean }> => success();
	let execCalls = 0;
	let execSignal: AbortSignal | undefined;
	const baseCalls: unknown[][] = [];
	const native = { prefix: "@audio", items: [file] };
	let suggest: AutocompleteProvider["getSuggestions"] = async () => native;
	const base: AutocompleteProvider = {
		triggerCharacters: ["#", "@", "$"],
		getSuggestions(...args) {
			baseCalls.push(args);
			return suggest(...args);
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			baseCalls.push([lines, cursorLine, cursorCol, item, prefix]);
			return { lines, cursorLine, cursorCol };
		},
		shouldTriggerFileCompletion(...args) {
			baseCalls.push(args);
			return false;
		},
	};
	let provider: AutocompleteProvider | undefined;
	type Handler = (event: unknown, ctx: unknown) => unknown;
	const hooks = new Map<string, Handler>();
	const ctx = { cwd, mode, hasUI: mode === "tui", ui: {
		addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider) { provider = factory(base); },
	} };
	devMemory({
		on: (name: string, handler: Handler) => hooks.set(name, handler),
		async exec(executable: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number; signal: AbortSignal }) {
			execCalls++;
			assert.equal(executable, join(home, ".local/bin/idea"));
			assert.deepEqual(args, ["list", "--json"]);
			assert.equal(options.cwd, home);
			assert.ok(options.timeout > 0 && options.maxBuffer > 0);
			assert.ok(!options.signal.aborted);
			execSignal = options.signal;
			return respond();
		},
	} as unknown as ExtensionAPI);
	const session = (name: string, event: unknown = {}) => hooks.get(name)!(event, ctx);
	const complete = (text: string, options = { signal: new AbortController().signal, force: false }) =>
		provider!.getSuggestions([text], 0, text.length, options);
	return {
		home, cwd, native, baseCalls, ctx, session, complete,
		get execCalls() { return execCalls; },
		get execSignal() { return execSignal; },
		get provider() { return provider; },
		set suggest(fn: AutocompleteProvider["getSuggestions"]) { suggest = fn; },
		set respond(fn: typeof respond) { respond = fn; },
	};
}

function labels(suggestions: Awaited<ReturnType<AutocompleteProvider["getSuggestions"]>>) {
	return suggestions?.items.map(item => item.label);
}

test("does not run idea lookups on startup or model requests, and never puts a loaded list into context", async t => {
	const f = fixture(t);
	const effort = join(f.home, "mem/dev/cfc/dev-effort");
	mkdirSync(effort, { recursive: true });
	writeFileSync(join(effort, "README.md"), "local note");
	f.session("session_start");
	assert.ok(f.provider);
	const modelRequest = async () => {
		f.session("before_agent_start");
		return JSON.stringify(await f.session("context_with_system", { messages: [{ role: "system" }] }));
	};
	assert.match(await modelRequest(), /dev-effort/);
	assert.equal(f.execCalls, 0);
	assert.ok((await f.complete("@audio"))?.items.length);
	assert.equal(f.execCalls, 1);
	assert.doesNotMatch(await modelRequest(), /audio-engine|z-project|mem\/ideas/);
	f.session("agent_settled");
	assert.equal(f.execCalls, 1);
});

test("does not register editor autocomplete in non-TUI modes", t => {
	const f = fixture(t, "cfc", "rpc");
	f.session("session_start");
	assert.equal(f.provider, undefined);
	assert.equal(f.execCalls, 0);
});

test("cfc lists all projects, highlights the first idea even against a native exact match, and keeps files", async t => {
	const f = fixture(t);
	f.session("session_start");
	assert.deepEqual(f.provider?.triggerCharacters, ["@", "#", "$"]);
	f.suggest = async (lines, line, col) => ({ prefix: lines[line].slice(0, col), items: [file] });
	const all = await f.complete("@");
	assert.deepEqual(labels(all), ["audio-engine · cfc", "audio-engine · z-project", "sync · dotfiles/skills", "audio-engine"]);
	const exact = await f.complete("@audio-engine");
	assert.equal(exact?.items.find(item => item.value === exact.prefix), exact?.items[0]);
	assert.strictEqual(exact?.items.at(-1), file);
	f.provider!.applyCompletion(["@audio-engine"], 0, 13, file, "@audio-engine");
	assert.deepEqual(f.baseCalls.at(-1), [["@audio-engine"], 0, 13, file, "@audio-engine"]);
	assert.deepEqual(labels(await f.complete("@DOTFILES/skills/sy")), ["sync · dotfiles/skills", "audio-engine"]);
	assert.equal(f.execCalls, 1);
});

test("bare @ in cfc exposes all active ideas beyond the filtered menu cap", async t => {
	const f = fixture(t);
	const entries = Array.from({ length: 35 }, (_, i) => `project/idea-${String(i).padStart(2, "0")}`);
	f.respond = async () => success(entries);
	f.suggest = async (lines, line, col) => ({ prefix: lines[line].slice(0, col), items: [file] });
	f.session("session_start");
	const all = (await f.complete("@"))!;
	assert.deepEqual(labels(all), [...entries.map(key => `${key.split("/")[1]} · project`), file.label]);
	const inserted = join(f.home, "mem/ideas", entries.at(-1)!, "README.md");
	assert.deepEqual(f.provider!.applyCompletion(["@"], 0, 1, all.items[34], "@"), {
		lines: [inserted], cursorLine: 0, cursorCol: inserted.length,
	});
	assert.equal((await f.complete("@idea"))?.items.length, 21, "typed prefixes keep the normal cap plus files");
	assert.deepEqual(labels(await f.complete("@idea-34")), ["idea-34 · project", file.label]);
	assert.equal(f.execCalls, 1);
});

test("other projects keep file completions first and rank ideas by canonical Git project", async t => {
	const f = fixture(t, "z-project/src");
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
	execFileSync("git", ["init", "-q", join(f.home, "z-project")], { env });
	f.session("session_start");
	assert.deepEqual(labels(await f.complete("@audio")), ["audio-engine", "audio-engine · z-project", "audio-engine · cfc"]);
	assert.equal(f.execCalls, 1);
});

test("delegates non-idea and explicit path contexts without ever calling idea", async t => {
	const f = fixture(t);
	mkdirSync(join(f.cwd, "src"));
	f.session("session_start");
	for (const text of ["", "please check", "mail@example.com", "#issue", "$other", "/mo", "/model @audio",
		"!echo @audio", "src/ma", "@src/ma", "@./src/ma", "@../cfc", "@~/m", "@/tmp", '@"work space @audio']) {
		assert.strictEqual(await f.complete(text, { signal: new AbortController().signal, force: true }), f.native, text);
	}
	assert.equal(f.provider!.shouldTriggerFileCompletion!(["x"], 0, 1), false);
	assert.deepEqual(f.baseCalls.at(-1), [["x"], 0, 1]);
	assert.equal(f.execCalls, 0);
});

test("falls back without changing a provider's prefix, items, trigger or insertion", async t => {
	const f = fixture(t);
	f.session("session_start");
	assert.strictEqual(await f.complete("@nonexistent"), f.native);
	const custom = { prefix: "wrapped @audio", items: [{ value: "$custom", label: "custom", trigger: "$" }] };
	f.suggest = async () => custom;
	const lines = ["wrapped @audio next"];
	const args = [lines, 0, 14, custom.items[0], custom.prefix] as const;
	assert.strictEqual(await f.provider!.getSuggestions(lines, 0, 14, { signal: new AbortController().signal }), custom);
	assert.deepEqual(f.provider!.applyCompletion(...args), { lines, cursorLine: 0, cursorCol: 14 });
	assert.deepEqual(f.baseCalls.at(-1), [...args]);
});

test("inserts only the selected path at the cursor without dropping surrounding text or triggering submit", async t => {
	const f = fixture(t);
	f.session("session_start");
	const lines = ["previous line", "read (@audio) then explain", "next line"];
	f.suggest = async () => f.native;
	const suggestions = (await f.provider!.getSuggestions(lines, 1, 12, { signal: new AbortController().signal }))!;
	assert.equal(suggestions.prefix, "@audio");
	const selected = { ...suggestions.items[1] }; // Another wrapper can copy an item to rename its label.
	assert.equal(selected.trigger, undefined);
	const inserted = join(f.home, "mem/ideas/z-project/audio-engine/README.md");
	assert.deepEqual(f.provider!.applyCompletion(lines, 1, 12, selected, suggestions.prefix), {
		lines: ["previous line", `read (${inserted}) then explain`, "next line"],
		cursorLine: 1, cursorCol: "read (".length + inserted.length,
	});
	assert.deepEqual(lines, ["previous line", "read (@audio) then explain", "next line"]);
	assert.equal(f.baseCalls.length, 1); // Idea selection does not run another provider's apply handler.
	assert.strictEqual(f.provider!.applyCompletion(["read nothing"], 0, 12, selected, "@audio").lines[0], "read nothing");
});

test("ignores malformed or unsafe entries and quotes odd paths without executing them", async t => {
	const f = fixture(t);
	const key = `folder with spaces/café/idea "quote" \\ emoji 🕊`;
	f.respond = async () => success([key, key, 123, {}, "absolute", "/etc/passwd", "cfc//readme", "cfc/../secret",
		"./cfc/audio", "cfc/unsafe\x1b[31m", "cfc/line\nfeed", "cfc/\u202ereverse", "cfc/bad\ud800", "cfc/", "cfc/trailing/"]);
	f.session("session_start");
	f.suggest = async () => null;
	const menu = (await f.complete("@"))!;
	assert.deepEqual(labels(menu), [`idea "quote" \\ emoji 🕊 · folder with spaces/café`]);
	const inserted = JSON.stringify(join(f.home, "mem", "ideas", key, "README.md"));
	assert.deepEqual(f.provider!.applyCompletion(["@"], 0, 1, menu.items[0], "@"), {
		lines: [inserted], cursorLine: 0, cursorCol: inserted.length,
	});
});

test("falls back on CLI errors, malformed JSON and truncated output; caches even failures briefly", async t => {
	const failures = [
		async () => { throw new Error("not installed"); },
		async () => ({ ...success(), code: 1, stderr: "private error" }),
		async () => ({ ...success(), truncated: true }),
		async () => ({ ...success(), stdout: "not JSON" }),
		async () => success({ ideas: listed }),
	];
	for (const failure of failures) {
		await t.test("native result on lookup failure", async sub => {
			const f = fixture(sub);
			f.respond = failure;
			f.session("session_start");
			assert.strictEqual(await f.complete("@audio"), f.native);
			assert.strictEqual(await f.complete("@audio-"), f.native);
			assert.equal(f.execCalls, 1);
		});
	}
});

test("coalesces in-flight requests and ignores cancelled results without cancelling the shared lookup", async t => {
	const f = fixture(t);
	const { promise, resolve } = Promise.withResolvers<ReturnType<typeof success>>();
	const started = Promise.withResolvers<void>();
	f.respond = () => { started.resolve(); return promise; };
	f.suggest = async () => null;
	f.session("session_start");
	const controller = new AbortController();
	const old = f.complete("@a", { signal: controller.signal, force: false });
	await started.promise;
	controller.abort();
	const next = f.complete("@audio");
	resolve(success());
	assert.equal(await old, null);
	assert.deepEqual(labels(await next), ["audio-engine · cfc", "audio-engine · z-project"]);
	assert.equal(f.execCalls, 1);
});

test("refreshes the cache only on demand and cancels an in-flight lookup on shutdown", async t => {
	const f = fixture(t);
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	f.suggest = async () => null;
	f.session("session_start");
	assert.deepEqual(labels(await f.complete("@audio")), ["audio-engine · cfc", "audio-engine · z-project"]);
	const load = Promise.withResolvers<ReturnType<typeof success>>();
	const started = Promise.withResolvers<void>();
	f.respond = () => { started.resolve(); return load.promise; };
	now += 2_001;
	assert.equal(f.execCalls, 1);
	const pending = f.complete("@audio");
	await started.promise;
	assert.equal(f.execCalls, 2);
	f.session("session_shutdown");
	assert.ok(f.execSignal?.aborted);
	load.resolve(success(["cfc/audio-after-shutdown"]));
	assert.equal(await pending, null);
});
