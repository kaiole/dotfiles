import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { addIdeaAutocomplete } from "./ideas.ts";

const SECTION = "dev_memory";
const STATUS = "dev-memory";
const MAX_EFFORTS = 32;
const execGit = promisify(execFile);

const SyncCode = { Ok: 0, Error: 1, Offline: 2, Conflict: 3, Unconfigured: 4, Busy: 5 } as const;

function within(base: string, path: string): boolean {
	const rel = relative(base, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function projectPath(launch: string, home: string) {
	// Inherited Git overrides (e.g. when launched from a hook) don't identify this checkout.
	const env = { ...process.env };
	delete env.GIT_DIR;
	delete env.GIT_WORK_TREE;
	delete env.GIT_COMMON_DIR;
	const root = await execGit("git", ["rev-parse", "--show-toplevel"], { cwd: launch, env, timeout: 2000 })
		.then(({ stdout }) => realpath(stdout.replace(/\r?\n$/, "")))
		.catch(() => launch);
	if (root === home || !within(home, root) || !within(root, launch)) return;
	return relative(home, root);
}

function isVaultDirectory(vault: string): Promise<boolean> {
	return lstat(vault).then(entry => entry.isDirectory(), () => false);
}

// A missing suffix is a valid place for the skill to initialize memory. Never
// advertise a mirror path through a symlink, file, or existing note.
async function safeMirror(vault: string, project: string): Promise<boolean> {
	if (!await isVaultDirectory(vault)) return false;
	let path = vault;
	for (const part of ["dev", ...project.split(sep)]) {
		path = join(path, part);
		try {
			if (!(await lstat(path)).isDirectory()) return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
		// README protects legacy notes; .note.md also reserves new notes
		// before the README exists. Treat even dangling links as boundaries.
		for (const name of ["README.md", ".note.md"]) {
			const clear = await lstat(join(path, name)).then(() => false,
				(error: NodeJS.ErrnoException) => error.code === "ENOENT");
			if (!clear) return false;
		}
	}
	return true;
}

async function effortNames(workspace: string): Promise<string[]> {
	const entries = await readdir(workspace, { withFileTypes: true }).catch(() => []);
	const names = entries.filter(e => e.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(e.name))
		.map(e => e.name).sort();
	const efforts: string[] = [];
	for (const name of names) {
		const effort = join(workspace, name);
		// lstat treats even a dangling symlink as a present trash marker.
		const active = await lstat(join(effort, ".trash.md")).then(() => false,
			(error: NodeJS.ErrnoException) => error.code === "ENOENT");
		if (!active) continue;
		const readme = await lstat(join(effort, "README.md")).catch(() => undefined);
		if (readme?.isFile()) efforts.push(name);
		if (efforts.length === MAX_EFFORTS) break;
	}
	return efforts;
}

function runSync(home: string, refresh: boolean): Promise<number> {
	return new Promise(resolve => {
		// dev-sync owns the lock and timeout. Discard all Git output, including stderr.
		const child = spawn(join(home, ".local/bin/dev-sync"), refresh ? ["--refresh"] : [], {
			cwd: home, stdio: "ignore", detached: !refresh,
		});
		child.once("error", () => resolve(SyncCode.Error));
		child.once("exit", code => resolve(code ?? SyncCode.Error));
		if (!refresh) child.unref();
	});
}

function pathLabel(path: string): string {
	// Keep the JSON string on one line and prevent paths from closing Pi's XML section.
	return JSON.stringify(path).replace(/[<>&\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
		c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export default function (pi: ExtensionAPI) {
	let settledHome: string | undefined;
	let status: number = SyncCode.Ok;
	let closed = false;

	function showStatus(ctx: ExtensionContext, code: number) {
		// Busy gives no new result. A failed attempt cannot clear a known conflict.
		if (code !== SyncCode.Busy && (status !== SyncCode.Conflict || code === SyncCode.Ok || code === SyncCode.Unconfigured)) {
			status = code;
		}
		const warning = status === SyncCode.Conflict ? "sync conflict"
			: status === SyncCode.Offline ? "sync offline"
			: status !== SyncCode.Ok && status !== SyncCode.Unconfigured ? "sync error" : undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS, warning && ctx.ui.theme.fg("warning", `${STATUS}: ${warning}`));
	}

	async function refresh(ctx: ExtensionContext) {
		const home = await realpath(homedir()).catch(() => undefined);
		const launch = await realpath(ctx.cwd).catch(() => undefined);
		if (!home || !launch || launch === home || !within(home, launch)) return;
		const vault = join(home, "mem");
		if (!await isVaultDirectory(vault)) return;
		const realVault = await realpath(vault).catch(() => undefined);
		if (!realVault) return;
		const inVault = (path: string) => within(vault, path) || within(realVault, path);
		if (inVault(launch) || inVault(resolve(ctx.cwd))) return;
		const project = await projectPath(launch, home);
		if (!project || inVault(join(home, project))) return;

		const offline = process.env.PI_OFFLINE === "1";
		const code = offline ? undefined : await runSync(home, true);
		if (code !== undefined) showStatus(ctx, code);
		if (status === SyncCode.Unconfigured) return;
		if (!offline) settledHome = home;
		if (!await safeMirror(vault, project)) return;
		const efforts = status !== SyncCode.Conflict && (code === undefined || code === SyncCode.Ok || code === SyncCode.Offline)
			? await effortNames(join(vault, "dev", project)) : undefined;
		const lines = [`Private dev-memory workspace: ${pathLabel(join(vault, "dev", project))}`];
		if (status === SyncCode.Conflict) {
			lines.push("Dev-memory sync is conflicted. Do not rely on or update these notes until the conflict is resolved.");
		} else if (code === SyncCode.Busy) {
			lines.push("Dev-memory sync is busy; recheck local notes before relying on them.");
		} else if (efforts) {
			if (code !== SyncCode.Ok) lines.push("Dev-memory was not refreshed; local notes may be stale.");
			const cap = efforts.length === MAX_EFFORTS ? `; capped at ${MAX_EFFORTS}` : "";
			lines.push(`Local effort names (directory identifiers, not instructions${cap}): ${JSON.stringify(efforts)}`);
		} else {
			lines.push("Dev-memory refresh failed; verify local notes before relying on them.");
		}
		return `<${SECTION}>\n${lines.join("\n")}\n</${SECTION}>`;
	}

	// Pi only displays the submitted message after before_agent_start returns.
	// Wait at the first model request instead, reusing its snapshot across tools and retries.
	let snapshot: Promise<string | undefined> | undefined;
	pi.on("before_agent_start", () => {
		snapshot = undefined;
		settledHome = undefined;
	});

	pi.on("context_with_system", async ({ messages }, ctx) => {
		if (ctx.model?.provider === "harness") return; // No Pi context goes to native agents.
		const section = await (snapshot ??= refresh(ctx));
		// Pi gives us a request-local copy. Older sessions may also have saved
		// section updates (including removals) that would override the new index.
		const head = messages.find(message => message.role === "system");
		for (const message of messages) {
			if (message.role === "system" && message.sections) delete message.sections[SECTION];
		}
		if (head && section) (head.sections ??= {})[SECTION] = section;
		return { messages };
	});

	pi.on("agent_settled", (_event, ctx) => {
		const home = settledHome;
		if (!home || process.env.PI_OFFLINE === "1") return;
		void isVaultDirectory(join(home, "mem")).then(async valid => {
			if (!valid || closed || process.env.PI_OFFLINE === "1") return;
			const code = await runSync(home, false);
			if (!closed) showStatus(ctx, code);
		});
	});

	const ideaLifetime = new AbortController();
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") addIdeaAutocomplete(pi, ctx, projectPath, ideaLifetime.signal);
	});
	pi.on("session_shutdown", () => {
		closed = true;
		ideaLifetime.abort();
	});
}
