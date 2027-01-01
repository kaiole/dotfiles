import type { ExtensionAPI, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { CodexInfo, CodexLimit } from "../harness/turn.ts";

export type UsageLimit = { reset: Date; percentUsed: number; weekly: boolean };
export type UsageLimits = { primary?: UsageLimit; secondary?: UsageLimit };

type Window = {
	used_percent?: unknown;
	reset_at?: unknown;
	resets_at?: unknown;
	window_minutes?: unknown;
	limit_window_seconds?: unknown;
};
const FALLBACK_INTERVAL = 5 * 60_000;

function asNumber(value: unknown): number | undefined {
	if (typeof value === "string" && value.trim()) value = Number(value);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formatTime(date: Date): string {
	const hours = date.getHours();
	const hour12 = hours % 12 || 12;
	const suffix = hours < 12 ? "am" : "pm";
	return `${hour12}:${date.getMinutes().toString().padStart(2, "0")}${suffix}`;
}

export function formatReset({ reset: date, weekly }: UsageLimit, now = new Date()): string {
	const sameDay = date.toDateString() === now.toDateString();
	return weekly && !sameDay
		? `${(date.getMonth() + 1).toString().padStart(2, "0")}/${date.getDate().toString().padStart(2, "0")}`
		: formatTime(date);
}

function limit(window: Window | undefined, defaultWeekly: boolean): UsageLimit | undefined {
	const percent = asNumber(window?.used_percent);
	const seconds = asNumber(window?.reset_at ?? window?.resets_at);
	if (percent === undefined || seconds === undefined) return;
	const reset = new Date(seconds * 1000);
	if (!(reset.getTime() > Date.now())) return;
	// A weekly-only account can report its week in the primary slot.
	const minutes = asNumber(window?.window_minutes);
	const duration = asNumber(window?.limit_window_seconds) ?? (minutes ?? 0) * 60;
	const weekly = duration > 0 ? duration === 7 * 86400
		: defaultWeekly || reset.getTime() - Date.now() > 5 * 60 * 60_000;
	return { reset, percentUsed: Math.max(0, Math.min(100, percent)), weekly };
}

// The CLI may be using a different account from Pi. Only use its own events.
export function nativeUsage(limits: CodexInfo["limits"]): UsageLimits {
	const window = (data?: CodexLimit): Window | undefined => data && ({
		used_percent: data.usedPercent, resets_at: data.resetsAt, window_minutes: data.windowDurationMins,
	});
	const primary = limit(window(limits?.primary), false);
	return { primary, secondary: primary?.weekly ? undefined : limit(window(limits?.secondary), true) };
}

// Prefer the limits already on Codex responses. Pi exposes credentials but no
// subscription quota API; use the dashboard only to seed or fill stale data.
export function watchCodexUsage(
	pi: ExtensionAPI,
	readCredential: typeof readStoredCredential,
	changed: (limits: UsageLimits) => void,
): () => void {
	let limits: UsageLimits = {};
	let request: AbortController | undefined;
	let nextCheck = 0;

	function update(primary?: Window, secondary?: Window, plan?: string) {
		const second = limit(secondary, true);
		const first = limit(primary, !second && (plan === "pro" || !!limits.primary?.weekly));
		if (!first && !second) return;
		const primaryLimit = first ?? limits.primary;
		limits = { primary: primaryLimit, secondary: primaryLimit?.weekly ? undefined : second ?? limits.secondary };
		nextCheck = Date.now() + FALLBACK_INTERVAL;
		changed(limits);
	}

	const offHeaders = pi.on("after_provider_response", ({ headers }) => {
		const window = (name: string) => ({
			used_percent: headers[`x-codex-${name}-used-percent`],
			reset_at: headers[`x-codex-${name}-reset-at`],
			window_minutes: headers[`x-codex-${name}-window-minutes`],
		});
		update(window("primary"), window("secondary"));
	});
	// WebSocket turns have no HTTP response hook.
	const offStream = pi.on("provider_stream_event", ({ provider, data }) => {
		const event = data as { type?: string; plan_type?: string; rate_limits?: { primary?: Window; secondary?: Window } };
		if (provider === "openai-codex" && event?.type === "codex.rate_limits") {
			update(event.rate_limits?.primary, event.rate_limits?.secondary, event.plan_type);
		}
	});

	async function refresh() {
		if (process.env.PI_OFFLINE || request || Date.now() < nextCheck) return;
		const previous = limits;
		try {
			// Reading stored OAuth must not renew tokens or execute API-key commands.
			const auth = readCredential("openai-codex");
			if (auth?.type !== "oauth" || !auth.access || typeof auth.accountId !== "string" || !auth.accountId) return;
			if (!(auth.expires > Date.now())) return;

			// Pi may only have renewed an expired credential during the first turn.
			nextCheck = Date.now() + FALLBACK_INTERVAL;
			request = new AbortController();
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
			const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
				headers: {
					Authorization: `Bearer ${auth.access}`,
					"ChatGPT-Account-Id": auth.accountId,
					"User-Agent": "codex-cli",
				},
				redirect: "error",
				signal,
			});
			if (!response.ok) return;
			const payload = await response.json() as { plan_type?: string; rate_limit?: { primary_window?: Window; secondary_window?: Window } };
			// Don't overwrite a newer response received while this request was in flight.
			if (signal.aborted || limits !== previous) return;
			update(payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window, payload.plan_type);
		} catch {
			// Keep any unexpired values if the dashboard is unreachable or changes shape.
		} finally {
			request = undefined;
		}
	}

	void refresh();
	const offSettled = pi.on("agent_settled", () => { void refresh(); });
	return () => {
		offHeaders();
		offStream();
		offSettled();
		request?.abort();
	};
}
