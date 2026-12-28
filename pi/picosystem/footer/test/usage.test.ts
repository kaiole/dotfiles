import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatReset, type UsageLimits, watchCodexUsage } from "../usage.ts";

const reset = Math.floor(Date.now() / 1000) + 3600;
const auth = { type: "oauth", access: "fake", refresh: "", accountId: "example", expires: reset * 1000 } as const;
const snapshot = () => Response.json({ rate_limit: {
	primary_window: { used_percent: 25, reset_at: reset },
	secondary_window: { used_percent: 40, reset_at: reset + 86400 },
} });

function start(t: TestContext, fetch: typeof globalThis.fetch, offline = false, initialAuth = auth) {
	const saved = process.env.PI_OFFLINE;
	if (offline) process.env.PI_OFFLINE = "1";
	else delete process.env.PI_OFFLINE;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = saved;
	});
	const network = t.mock.method(globalThis, "fetch", fetch);
	const handlers = new Map<string, (event: unknown) => unknown>();
	const pi = { on(name: string, handler: (event: unknown) => unknown) {
		handlers.set(name, handler);
		return () => handlers.delete(name);
	} } as unknown as ExtensionAPI;
	const credential = t.mock.fn(() => initialAuth);
	const updates: UsageLimits[] = [];
	const stop = watchCodexUsage(pi, credential, (limits) => updates.push(limits));
	t.after(stop);
	return { handlers, network, credential, updates, stop };
}

test("offline: no credential lookup or network, still track HTTP and WebSocket limits", (t) => {
	const { handlers, network, credential, updates } = start(t, async () => snapshot(), true);
	handlers.get("after_provider_response")!({ headers: {
		"x-codex-primary-used-percent": "0", "x-codex-primary-reset-at": String(reset),
		"x-codex-secondary-used-percent": "35", "x-codex-secondary-reset-at": "0",
	} });
	handlers.get("provider_stream_event")!({ provider: "openai-codex", data: {
		type: "codex.rate_limits", rate_limits: {
			primary: { used_percent: null, resets_at: reset }, secondary: { used_percent: 60, resets_at: reset },
		},
	} });
	handlers.get("agent_settled")!({});
	assert.equal(credential.mock.callCount(), 0);
	assert.equal(network.mock.callCount(), 0);
	assert.equal(updates.length, 2);
	assert.equal(updates[0].secondary, undefined);
	assert.equal(updates[1].primary?.percentUsed, 0);
	assert.equal(updates[1].secondary?.percentUsed, 60);
});

test("seed both windows, rate-limit settled refreshes, retain limits on failure", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { handlers, updates, network } = start(t, async () => snapshot());
	await setImmediate();
	assert.equal(updates[0].primary?.percentUsed, 25);
	assert.equal(updates[0].secondary?.reset.getTime(), (reset + 86400) * 1000);
	const settled = handlers.get("agent_settled")!;
	assert.equal(settled({}), undefined);
	assert.equal(network.mock.callCount(), 1);
	network.mock.mockImplementation(async () => { throw new Error("unreachable"); });
	t.mock.timers.tick(300_000);
	assert.equal(settled({}), undefined);
	settled({});
	await setImmediate();
	assert.equal(network.mock.callCount(), 2);
	assert.equal(updates.length, 1);
});

test("weekly-only Pro uses the reset date until reset day, even in the primary slot", async (t) => {
	const now = new Date(2026, 5, 10, 23);
	t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
	const reset_at = new Date(2026, 5, 11, 1, 15).getTime() / 1000;
	const { updates, handlers } = start(t, async () => Response.json({ rate_limit: {
		primary_window: { used_percent: 47, reset_at, limit_window_seconds: 604800 },
		secondary_window: null,
	} }), false, { ...auth, expires: reset_at * 1000 });
	await setImmediate();
	handlers.get("after_provider_response")!({ headers: {
		"x-codex-primary-used-percent": "48", "x-codex-primary-reset-at": String(reset_at),
		"x-codex-primary-window-minutes": "10080",
	} });
	handlers.get("provider_stream_event")!({ provider: "openai-codex", data: {
		type: "codex.rate_limits", plan_type: "pro", rate_limits: {
			primary: { used_percent: 49, reset_at, window_minutes: 10080 },
		},
	} });
	assert.deepEqual(updates.map(({ primary }) => primary?.percentUsed), [47, 48, 49]);
	for (const { primary, secondary } of updates) {
		assert.equal(secondary, undefined);
		assert.equal(formatReset(primary!), "06/11");
		assert.equal(formatReset(primary!, new Date(2026, 5, 11)), "1:15am");
	}
});

test("Plus keeps the five-hour time and weekly date across midnight", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 10, 23).getTime() });
	const { handlers, updates } = start(t, async () => snapshot(), true);
	handlers.get("provider_stream_event")!({ provider: "openai-codex", data: {
		type: "codex.rate_limits", plan_type: "plus", rate_limits: {
			primary: { used_percent: 12, reset_at: new Date(2026, 5, 11, 2).getTime() / 1000, window_minutes: 300 },
			secondary: { used_percent: 43, reset_at: new Date(2026, 5, 14).getTime() / 1000, window_minutes: 10080 },
		},
	} });
	assert.equal(formatReset(updates[0].primary!), "2:00am");
	assert.equal(formatReset(updates[0].secondary!), "06/14");
});

test("expired credentials are skipped until Pi renews them", async (t) => {
	const { handlers, credential, network } = start(t, async () => snapshot(), false, { ...auth, expires: 0 });
	assert.equal(network.mock.callCount(), 0);
	credential.mock.mockImplementation(() => auth);
	handlers.get("agent_settled")!({});
	await setImmediate();
	assert.equal(network.mock.callCount(), 1);
});

test("a late dashboard response cannot overwrite fresher provider data", async (t) => {
	const { handlers, updates } = start(t, async () => snapshot());
	handlers.get("after_provider_response")!({ headers: {
		"x-codex-primary-used-percent": "37", "x-codex-primary-reset-at": String(reset),
	} });
	await setImmediate();
	assert.equal(updates.length, 1);
	assert.equal(updates[0].primary?.percentUsed, 37);
});

test("disposal aborts in-flight work, unsubscribes, and suppresses late renders", async (t) => {
	const { handlers, network, updates, stop } = start(t, async () => snapshot());
	stop();
	assert.equal(handlers.size, 0);
	assert.equal(network.mock.calls[0].arguments[1]?.signal?.aborted, true);
	await setImmediate();
	assert.deepEqual(updates, []);
});
