import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";

type Outcome = "finished" | "error" | "aborted";
export type Phase = "running" | "attention" | Outcome | "shutdown";

/** The same lifecycle for notifi and woke, even when only one package is loaded. */
export function watchActivity(
	pi: ExtensionAPI,
	update: (
		phase: Phase, ctx: ExtensionContext, workers: boolean, shutdownReason?: SessionShutdownEvent["reason"],
	) => void | Promise<void>,
) {
	let agent = false;
	let compacting = false;
	let waiting = false;
	let workers = false;
	let closed = false;
	let outcome: Outcome = "finished";
	let context: ExtensionContext | undefined;
	let drain: NodeJS.Immediate | undefined;

	function sync(ctx: ExtensionContext) {
		if (closed) return;
		context = ctx;
		const phase = waiting ? "attention" : agent || compacting || workers ? "running" : outcome;
		return update(phase, ctx, workers);
	}

	pi.on("agent_start", (_event, ctx) => {
		agent = true;
		outcome = "error"; // Don't report success if the run dies before a reply.
		return sync(ctx);
	});
	// Only remember the last attempt. A retry, compaction or queued follow-up
	// can still replace this outcome before the one final agent_settled.
	pi.on("agent_end", ({ messages }) => {
		const reason = messages.findLast(message => message.role === "assistant")?.stopReason;
		outcome = reason === "aborted" ? "aborted" : reason === "stop" || reason === "toolUse" ? "finished" : "error";
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!agent) return;
		agent = waiting = false;
		if (event.aborted) outcome = "aborted"; // Esc can also interrupt a tool or retry backoff.
		return sync(ctx);
	});

	pi.on("session_before_compact", (event, ctx) => {
		compacting = true;
		// Automatic compaction can begin even before a prompt's first agent_start.
		if (event.reason !== "manual") agent = true;
		return sync(ctx);
	});
	function compacted(ctx: ExtensionContext, result: Outcome) {
		if (!compacting) return;
		compacting = false;
		if (!agent) outcome = result;
		return sync(ctx);
	}
	pi.on("session_compact", (_event, ctx) => compacted(ctx, "finished"));
	pi.on("session_compact_failed", (event, ctx) => compacted(ctx, event.aborted ? "aborted" : "error"));

	// Pi coalesces blocking dialogs into one span, but also emits these for
	// idle slash commands. Don't turn a user-opened picker into an alert.
	pi.on("ui_prompt_start", (_event, ctx) => {
		if (!agent && !compacting) return;
		waiting = true;
		void sync(ctx);
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (!waiting) return;
		waiting = false;
		void sync(ctx);
	});

	// Drain independently: a worker may finish while a job is still running
	// or waiting to hand off its result during compaction.
	const busy = new Set<string>();
	const sources = ["delegate:activity", "jobs:activity", "jobs:delivery"];
	const subscriptions = sources.map(source => pi.events.on(source, data => {
		if (!context || closed) return;
		const { active, queued = 0 } = data as { active: number; queued?: number };
		if (active + queued > 0) {
			clearImmediate(drain);
			busy.add(source);
			workers = true;
			return sync(context);
		}
		if (!busy.delete(source) || busy.size) return;
		// Send results before reporting zero. Let Pi begin the
		// next run, or settle here if cancellation requested no new turn.
		drain = setImmediate(() => {
			workers = false;
			if (context && (agent || compacting || context.isIdle())) void sync(context);
		});
	}));
	pi.on("session_shutdown", ({ reason }, ctx) => {
		if (closed) return;
		closed = true;
		clearImmediate(drain);
		for (const unsubscribe of subscriptions) unsubscribe();
		context = undefined;
		return update("shutdown", ctx, false, reason);
	});
}
