import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { watchActivity, type Phase } from "../activity.ts";

const STATE_ENTRY = "notifi-state";

/** Runs `notifi`; resolves to its output, or to `failed: <why>`. */
const notifi = (...args: string[]) =>
	new Promise<string>((resolve) => {
		execFile("notifi", args, { encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) =>
			resolve(error ? `failed: ${stderr.trim() || error.message}` : stdout.trim()),
		);
	});

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let phase: Phase | undefined;
	// UI prompt and event bus handlers aren't awaited. Keep writes to the
	// pane in order and drain them before reload or exit.
	let tail = Promise.resolve("");
	function send(ctx: ExtensionContext, ...args: string[]) {
		tail = tail.then(() => notifi(...args));
		return tail.then(outcome => {
			if (outcome.startsWith("failed") && ctx.hasUI && phase !== "shutdown") {
				ctx.ui.notify(`notifi ${outcome}`, "warning");
			}
			return outcome;
		});
	}
	async function publish(ctx: ExtensionContext) {
		if (phase === "shutdown" || !enabled || !ctx.hasUI) {
			await send(ctx, "dismiss", "--app", "pi");
		} else if (phase === "running") {
			await send(ctx, "start", "--app", "pi");
		} else if (phase) {
			await send(ctx, "show", "--app", "pi", "--event", phase, "-v");
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const state = entry.data as { enabled?: unknown } | undefined;
			if (typeof state?.enabled === "boolean") enabled = state.enabled;
		}
		// tmux can report Node rather than Pi before there is a stop record.
		if (ctx.mode === "tui" && process.env.TMUX_PANE) await send(ctx, "register-pi");
	});

	watchActivity(pi, async (next, ctx, _workers, shutdownReason) => {
		if (phase === next) return;
		const previous = phase;
		phase = next;
		// /reload keeps the same Pi process and pane. Leave pending/seen
		// untouched, but don't carry over cancelled workers or dialogs.
		if (shutdownReason === "reload" && previous !== "running" && previous !== "attention") {
			await tail;
			return;
		}
		if (next === "running" || next === "shutdown" || (ctx.hasUI && enabled)) return publish(ctx);
	});

	pi.registerCommand("notifi", {
		description: "Desktop notifications when pi finishes: status | test | on | off",
		handler: async (args, ctx) => {
			const subcommand = args.trim().toLowerCase() || "status";
			if (subcommand === "on" || subcommand === "off") {
				const changed = enabled !== (subcommand === "on");
				enabled = subcommand === "on";
				pi.appendEntry(STATE_ENTRY, { enabled });
				if (!enabled || (changed && (phase === "running" || phase === "attention"))) await publish(ctx);
				ctx.ui.notify(`notifi ${enabled ? "enabled" : "disabled"}`, "info");
			} else if (subcommand === "test") {
				const outcome = await send(ctx, "show", "--app", "pi", "--event", "finished", "-v", "--force");
				ctx.ui.notify(`notifi test: ${outcome}`, "info");
			} else {
				ctx.ui.notify(`notifi is ${enabled ? "enabled" : "disabled"}; desktop delivery ${await notifi("status")}`, "info");
			}
		},
	});
}
