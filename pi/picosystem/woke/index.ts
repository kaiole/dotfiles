import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { watchActivity } from "../activity.ts";
import { IdleInhibitor } from "./inhibitor.ts";

export default function woke(pi: ExtensionAPI) {
	if (process.platform !== "linux" && process.platform !== "darwin") return;
	let working = false;
	let waiting = false;
	let context: ExtensionContext | undefined;
	let lastError: string | undefined;
	const inhibitor = new IdleInhibitor((message) => {
		lastError = message;
		const warning = `woke: automatic sleep is not inhibited. ${message}`;
		if (context?.hasUI) context.ui.notify(warning, "warning");
		else process.stderr.write(`${warning}\n`);
	});

	watchActivity(pi, (phase, ctx, workers) => {
		context = phase === "shutdown" ? undefined : ctx;
		waiting = phase === "attention";
		// A prompt blocks the parent, not independent background workers.
		const needed = phase === "running" || workers;
		if (working === needed) return;
		working = needed;
		if (working) {
			lastError = undefined;
			return inhibitor.acquire();
		}
		inhibitor.release();
	});
	pi.registerCommand("woke", {
		description: "Show automatic sleep inhibition status",
		handler: async (_args, ctx) => {
			const status = inhibitor.active ? "keeping the computer awake"
				: lastError ? `not inhibiting sleep: ${lastError}`
				: working ? "acquiring idle inhibitor"
				: waiting ? "waiting for input; normal sleep allowed"
				: "idle; normal sleep allowed";
			ctx.ui.notify(`woke: ${status}`, lastError ? "warning" : "info");
		},
	});
}
