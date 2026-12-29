import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { watchActivity, type Phase } from "../activity.ts";

const STATE_ENTRY = "notifi-state";
type ThreadAlert = "attention" | "error";
const busy = (phase?: Phase) => phase === "running" || phase === "attention";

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
	let stop: "quiet" | "error" | undefined;
	let context: ExtensionContext | undefined;
	let startupAlert: ThreadAlert | undefined;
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
	async function publish(ctx: ExtensionContext, event: Phase | "quiet" | undefined = phase) {
		if (event === "quiet" || event === "shutdown" || !enabled || !ctx.hasUI) {
			await send(ctx, "dismiss", "--app", "pi");
		} else if (event === "running") {
			await send(ctx, "start", "--app", "pi");
		} else if (event) {
			await send(ctx, "show", "--app", "pi", "--event", event, "-v");
		}
	}

	// Threads run in separate Pi processes. Change only this pane's stop,
	// never the work/worker counts used by woke and the delivery barrier.
	function alert(event: ThreadAlert) {
		// Another extension's session_start may run before we restore preferences.
		if (!context) {
			startupAlert = event;
			return;
		}
		if (enabled && context.hasUI && !busy(phase) && context.isIdle()) return publish(context, event);
	}
	const unsubscribe = pi.events.on("threads:activity", data => {
		if (!data || typeof data !== "object") return;
		if ("quiet" in data && typeof data.quiet === "boolean" && busy(phase)) {
			stop = "fault" in data && data.fault === true ? "error" : data.quiet ? "quiet" : undefined;
		}
		if ("alert" in data && (data.alert === "attention" || data.alert === "error")) return alert(data.alert);
	});
	// A retry or worker result can start a new run without a phase change.
	pi.on("agent_start", () => { stop = undefined; });
	pi.on("session_start", async (_event, ctx) => {
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const state = entry.data as { enabled?: unknown } | undefined;
			if (typeof state?.enabled === "boolean") enabled = state.enabled;
		}
		// tmux can report Node rather than Pi before there is a stop record.
		if (ctx.mode === "tui" && process.env.TMUX_PANE) await send(ctx, "register-pi");
		context = ctx;
		if (startupAlert) await alert(startupAlert);
	});

	watchActivity(pi, async (next, ctx, _workers, shutdownReason) => {
		if (phase === next) return;
		const previous = phase;
		phase = next;
		if (next === "shutdown") {
			unsubscribe();
			context = undefined;
		}
		const event = stop && next === "finished" ? stop : next;
		if (!busy(next)) stop = undefined;
		// /reload keeps the same Pi process and pane. Leave pending/seen
		// untouched, but don't carry over cancelled workers or dialogs.
		if (shutdownReason === "reload" && !busy(previous)) {
			await tail;
			return;
		}
		if (next === "running" || next === "shutdown" || (ctx.hasUI && enabled)) return publish(ctx, event);
	});

	pi.registerCommand("notifi", {
		description: "Desktop notifications when pi finishes: status | test | on | off",
		handler: async (args, ctx) => {
			const subcommand = args.trim().toLowerCase() || "status";
			if (subcommand === "on" || subcommand === "off") {
				const changed = enabled !== (subcommand === "on");
				enabled = subcommand === "on";
				pi.appendEntry(STATE_ENTRY, { enabled });
				if (!enabled || (changed && busy(phase))) await publish(ctx);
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
