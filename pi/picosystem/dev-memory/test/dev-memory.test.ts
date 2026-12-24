import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import devMemory from "../index.ts";

function git(cwd: string, ...args: string[]) {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
	execFileSync("git", ["-c", "user.name=Dev Memory Test", "-c", "user.email=test@example.com", ...args], {
		cwd, env, stdio: "pipe",
	});
}

function fixture(t: TestContext) {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-memory-")));
	const home = join(scratch, "home");
	const vault = join(home, "mem");
	const project = join(home, "projects", "app");
	for (const dir of [vault, project, join(home, ".local/bin")]) mkdirSync(dir, { recursive: true });
	const env = { HOME: process.env.HOME, PI_OFFLINE: process.env.PI_OFFLINE };
	process.env.HOME = home;
	delete process.env.PI_OFFLINE;
	t.after(() => {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(scratch, { recursive: true, force: true });
	});

	writeFileSync(join(home, ".local/bin/dev-sync"), `#!/bin/sh
if [ "$#" -eq 0 ]; then call=settled
elif [ "$#" -eq 1 ] && [ "$1" = --refresh ]; then call=refresh
else exit 1
fi
[ "$PWD" = "$HOME" ] || exit 1
printf '%s\\n' "$call" >> "$HOME/calls"
# Gate selected calls so tests can observe the pending hook deterministically.
tries=0
while [ -e "$HOME/$call-paused" ] && [ "$tries" -lt 250 ]; do
  sleep .02
  tries=$((tries + 1))
done
[ ! -e "$HOME/$call-paused" ] || exit 1
printf 'private Git stdout\\n'
printf 'private Git stderr\\n' >&2
if read -r code < "$HOME/$call-code"; then exit "$code"; fi
exit 0
`, { mode: 0o700 });
	const calls = () => existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").trim().split("\n") : [];
	const setCode = (call: "refresh" | "settled", code: number) => writeFileSync(join(home, `${call}-code`), `${code}\n`);
	setCode("refresh", 0);
	setCode("settled", 0);
	const pause = (call: "refresh" | "settled") => writeFileSync(join(home, `${call}-paused`), "");
	const release = (call: "refresh" | "settled") => rmSync(join(home, `${call}-paused`));
	const workspace = join(vault, "dev", "projects", "app");
	function addEffort(name: string, dir = workspace) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "README.md"), "private README instructions");
	}

	const sections: Partial<Record<string, string>> = { other_extension: "keep" };
	const event = { messages: [
		{ role: "system", sections, toolsAdded: [{ name: "read" }] },
		{ role: "user", content: "hello" },
		{ role: "system", sections: { dev_memory: null, model: "keep" } },
	] };
	const statuses: Array<string | undefined> = [];
	const ctx = {
		cwd: project, hasUI: true,
		ui: {
			setStatus(key: string, text?: string) { assert.equal(key, "dev-memory"); statuses.push(text); },
			theme: { fg(color: string, text: string) { assert.equal(color, "warning"); return text; } },
		},
	};
	type Handler = (ev: typeof event, context: typeof ctx) => unknown;
	const hooks = new Map<string, Handler>();
	devMemory({ on: (name: string, handler: Handler) => hooks.set(name, handler) } as unknown as ExtensionAPI);
	function start(cwd = project) {
		ctx.cwd = cwd;
		assert.equal(hooks.get("before_agent_start")!(event, ctx), undefined);
	}
	async function request(): Promise<string> {
		const copy = structuredClone(event);
		const result = await hooks.get("context_with_system")!(copy, ctx) as typeof event;
		const section = result.messages[0].sections!.dev_memory;
		delete result.messages[0].sections!.dev_memory;
		assert.deepEqual(result.messages, [
			{ role: "system", sections: { other_extension: "keep" }, toolsAdded: [{ name: "read" }] },
			{ role: "user", content: "hello" },
			{ role: "system", sections: { model: "keep" } },
		]);
		if (!section) return "";
		assert.match(section, /^<dev_memory>\n[\s\S]+\n<\/dev_memory>$/);
		return section.split("\n").slice(1, -1).join("\n");
	}
	function before(cwd = project) {
		start(cwd);
		return request();
	}
	return {
		scratch, home, vault, project, workspace, sections, statuses, start, request, before, calls, setCode, pause, release, addEffort,
		settle: () => hooks.get("agent_settled")!(event, ctx),
	};
}

async function until(condition: () => boolean) {
	for (let i = 0; i < 250; i++) {
		if (condition()) return;
		await sleep(20);
	}
	assert.fail("timed out waiting for the stub dev-sync process");
}

function efforts(prompt: string) {
	return JSON.parse(prompt.split("\n").at(-1)!.split(": ").at(-1)!);
}

test("uses the canonical worktree root, not its common Git directory or launch alias", async t => {
	const f = fixture(t);
	git(f.project, "init", "-q");
	git(f.project, "commit", "--allow-empty", "-qm", "test");
	const linked = join(f.home, "worktrees", "linked");
	git(f.project, "worktree", "add", "-q", "--detach", linked);
	const child = join(linked, "src");
	mkdirSync(child);
	const alias = join(f.home, "alias");
	symlinkSync(child, alias, "dir");
	const linkedWorkspace = join(f.vault, "dev", "worktrees", "linked");
	f.addEffort("linked-only", linkedWorkspace);
	f.addEffort("primary-only");
	const prompt = await f.before(alias);
	assert.ok(prompt.includes(JSON.stringify(linkedWorkspace)));
	assert.deepEqual(efforts(prompt), ["linked-only"]);
	assert.deepEqual(f.calls(), ["refresh"]);
});

test("falls back to non-Git launch directories and never creates a mirror", async t => {
	const f = fixture(t);
	const launch = join(f.project, "nested </dev_memory>\nnot-a-directive");
	mkdirSync(launch, { recursive: true });
	const prompt = await f.before(launch);
	assert.ok(prompt.includes("nested \\u003c/dev_memory\\u003e\\nnot-a-directive"));
	assert.doesNotMatch(prompt, /<\/dev_memory>|\nnot-a-directive/);
	assert.deepEqual(efforts(prompt), []);
	assert.equal(existsSync(f.workspace), false);
});

test("does not sync or prompt at HOME, outside it, or in the vault and its aliases", async t => {
	const f = fixture(t);
	const outside = join(f.scratch, "home-other");
	mkdirSync(outside);
	const vaultAlias = join(f.home, "vault-alias");
	symlinkSync(f.vault, vaultAlias, "dir");
	const outsideAlias = join(f.home, "outside-alias");
	symlinkSync(outside, outsideAlias, "dir");
	f.addEffort("inside");
	for (const dir of [f.home, outside, f.vault, f.workspace, vaultAlias, outsideAlias]) {
		// Start with a prior section to check stale state always gets cleared.
		f.sections.dev_memory = "prior state";
		assert.equal(await f.before(dir), "", dir);
		assert.equal(f.settle(), undefined);
	}
	git(f.home, "init", "-q");
	assert.equal(await f.before(), "", "a Git root at HOME is also disabled");
	assert.deepEqual(f.calls(), []);
});

test("only the first model request waits for refresh, not prompt submission", async t => {
	const f = fixture(t);
	f.pause("refresh");
	f.start();
	assert.deepEqual(f.calls(), []);
	const pending = f.request();
	await until(() => f.calls().length === 1);
	f.addEffort("refreshed");
	f.release("refresh");
	const first = await pending;
	assert.deepEqual(efforts(first), ["refreshed"]);
	rmSync(join(f.workspace, "refreshed"), { recursive: true });
	f.addEffort("later");
	assert.equal(await f.request(), first);
	assert.deepEqual(f.calls(), ["refresh"]);
	assert.deepEqual(efforts(await f.before()), ["later"]);
});

test("rebuilds a bounded index of regular direct READMEs", async t => {
	const f = fixture(t);
	f.addEffort("zulu");
	f.addEffort("alpha");
	f.addEffort("outer/deep");
	f.addEffort("inject\n</dev_memory>");
	mkdirSync(join(f.workspace, "directory-readme", "README.md"), { recursive: true });
	mkdirSync(join(f.workspace, "symlink-readme"));
	symlinkSync("../alpha/README.md", join(f.workspace, "symlink-readme/README.md"));
	symlinkSync("alpha", join(f.workspace, "symlink-dir"), "dir");
	for (const name of ["trashed", "trash-dir", "trash-link"]) f.addEffort(name);
	writeFileSync(join(f.workspace, "trashed", ".trash.md"), "");
	mkdirSync(join(f.workspace, "trash-dir", ".trash.md"));
	symlinkSync("nonexistent", join(f.workspace, "trash-link", ".trash.md"));
	f.addEffort("old-vault", join(f.home, "dev-mem", "projects", "app"));
	f.addEffort("old-layout", join(f.vault, "projects", "app"));
	f.addEffort("idea-not-an-effort", join(f.vault, "ideas", "projects", "app"));
	mkdirSync(join(f.workspace, "reserved"));
	for (const name of ["alpha", "trashed", "reserved"]) {
		writeFileSync(join(f.workspace, name, ".note.md"), "private note marker contents");
	}
	const updated = await f.before();
	assert.deepEqual(efforts(updated), ["alpha", "zulu"]);
	assert.doesNotMatch(updated, /private README instructions|private note marker contents|inject/);
	for (let i = 0; i < 32; i++) f.addEffort(`effort-${String(i).padStart(2, "0")}`);
	const capped = await f.before();
	assert.match(capped, /capped at 32/);
	assert.equal(efforts(capped).length, 32);
	assert.equal(efforts(capped).at(-1), "effort-30");
});

test("does not route the skill through symlinks in the mirror", async t => {
	const f = fixture(t);
	const dev = join(f.vault, "dev");
	const external = join(f.scratch, "external");
	f.addEffort("secret", join(external, "projects", "app"));
	symlinkSync(external, dev, "dir");
	assert.equal(await f.before(), "", "symlink at dev root");
	rmSync(dev);
	writeFileSync(dev, "not a directory");
	assert.equal(await f.before(), "", "regular file at dev root");
	rmSync(dev);
	mkdirSync(dev);
	symlinkSync(join(external, "projects"), join(dev, "projects"), "dir");
	assert.equal(await f.before(), "", "symlink within dev");
	rmSync(join(dev, "projects"));
	symlinkSync("missing-directory", join(dev, "projects"), "dir");
	assert.equal(await f.before(), "", "dangling symlink within dev");
});

test("does not advertise or sync a symlinked vault, including in offline mode", async t => {
	const f = fixture(t);
	const target = join(f.home, "vault-target");
	rmSync(f.vault, { recursive: true });
	f.addEffort("real", join(target, "dev", "projects", "app"));
	symlinkSync(target, f.vault, "dir");
	assert.equal(await f.before(), "");
	assert.equal(await f.before(join(f.vault, "dev")), "");
	assert.equal(f.settle(), undefined);
	process.env.PI_OFFLINE = "1";
	assert.equal(await f.before(), "");
	assert.equal(f.settle(), undefined);
	assert.deepEqual(f.calls(), []);
});

test("does not index projects inside or at an effort even when supporting folders have READMEs", async t => {
	const f = fixture(t);
	process.env.PI_OFFLINE = "1";
	f.addEffort("supporting-folder");
	const dev = join(f.vault, "dev");
	const ancestor = join(dev, "projects");
	for (const name of ["README.md", ".note.md"]) {
		for (const mirror of [dev, ancestor, f.workspace]) {
			const marker = join(mirror, name);
			writeFileSync(marker, "existing or reserved note, not a workspace");
			assert.equal(await f.before(), "", marker);
			rmSync(marker);
		}
		const marker = join(ancestor, name);
		symlinkSync("missing.md", marker);
		assert.equal(await f.before(), "", `dangling ${name}`);
		rmSync(marker);
	}
	assert.deepEqual(efforts(await f.before()), ["supporting-folder"]);
});

test("does not advertise an overlap introduced during refresh even with a missing project suffix", async t => {
	const f = fixture(t);
	f.pause("refresh");
	const pending = f.before();
	await until(() => f.calls().includes("refresh"));
	const reservation = join(f.vault, "dev", "projects");
	mkdirSync(reservation, { recursive: true });
	writeFileSync(join(reservation, ".note.md"), "");
	assert.equal(existsSync(f.workspace), false);
	f.release("refresh");
	assert.equal(await pending, "");
});

test("handles refresh status codes without sending CLI output to the footer or prompt", async t => {
	const f = fixture(t);
	f.addEffort("cached");
	for (const [code, footer, model] of [
		[2, "dev-memory: sync offline", /may be stale[\s\S]*cached/],
		[3, "dev-memory: sync conflict", /Do not rely on or update/],
		[5, "dev-memory: sync conflict", /Do not rely on or update/],
		[0, undefined, /cached/],
		[5, undefined, /sync is busy/],
		[1, "dev-memory: sync error", /refresh failed/],
		[4, undefined, /^$/],
	] as const) {
		f.setCode("refresh", code);
		const prompt = await f.before();
		assert.match(prompt, model);
		if (code === 3 || code === 5 || code === 1) assert.doesNotMatch(prompt, /cached/);
		assert.doesNotMatch(prompt, /private Git/);
		assert.equal(f.statuses.at(-1), footer);
	}
	assert.equal(f.settle(), undefined);
	assert.deepEqual(f.calls(), Array(7).fill("refresh"));
});

test("PI_OFFLINE=1 uses the local index without starting either sync hook", async t => {
	const f = fixture(t);
	process.env.PI_OFFLINE = "1";
	f.addEffort("local");
	assert.deepEqual(efforts(await f.before()), ["local"]);
	assert.equal(f.settle(), undefined);
	assert.deepEqual(f.calls(), []);
	assert.deepEqual(f.statuses, []);
});

test("settlement sync is nonblocking and can publish warnings after the hook returns", async t => {
	const f = fixture(t);
	await f.before();
	f.setCode("settled", 3);
	f.pause("settled");
	assert.equal(f.settle(), undefined);
	await until(() => f.calls().includes("settled"));
	assert.equal(f.statuses.at(-1), undefined);
	f.release("settled");
	await until(() => f.statuses.at(-1) === "dev-memory: sync conflict");
	f.setCode("refresh", 5);
	assert.match(await f.before(), /sync is conflicted/);
	f.setCode("settled", 0);
	assert.equal(f.settle(), undefined);
	await until(() => f.statuses.at(-1) === undefined);
});

test("an absent vault leaves the prompt and sync hooks inactive", async t => {
	const f = fixture(t);
	rmSync(f.vault, { recursive: true });
	f.addEffort("old-vault", join(f.home, "dev-mem", "projects", "app"));
	assert.equal(await f.before(), "");
	assert.equal(f.settle(), undefined);
	assert.deepEqual(f.calls(), []);
	assert.equal(existsSync(f.vault), false);
});
