import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Only the host supplied by pi-check; sandbox even the SDK import. No CLI
// except our fixture is on PATH, no inherited credentials or real agent dir.
const options = { skip: !process.env.PI_SDK, timeout: 35_000 };
test("installed Pi: TUI input → native stream → transcript; reject utility, transformed, restricted and queued calls",
  options, t => exercise(t, "admission"));
test("installed Pi: Codex settings, consent, Fast and effort on fresh and resumed turns",
  options, t => exercise(t, "controls"));

function exercise(t: TestContext, scenario: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "harness-sdk-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  mkdirSync(agent);
  writeFileSync(join(cwd, "codex"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = packet => console.log(JSON.stringify(packet));
const threadId = "test-thread";
const entry = (model, isDefault = false, hidden = false) => ({
  id: "catalog-" + model, displayName: "Display " + model, model, hidden, isDefault,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: ["medium", "high", "persistent"].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
  serviceTiers: isDefault ? [] : [
    { id: "priority", name: "Fast", description: "Higher usage" },
    { id: "ultrafast", name: "Ultrafast", description: "Highest usage" },
    { id: "flex", name: "Flex", description: "May be slower" },
  ],
});
appendFileSync("launches", "codex\\n");
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync("requests", line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: "pi_harness/0.180.0 (test)" } });
  // The CLI uses a different model than the catalog default, on page two.
  else if (method === "model/list") send({ id, result: params.cursor === "more"
    ? { data: [entry("gpt-6.3-astra"), entry("test-model")], nextCursor: null }
    : { data: [entry("suggested", true), entry("hidden-model", false, true)], nextCursor: "more" } });
  else if (method === "experimentalFeature/list") send({ id, result: {
    data: [{ name: "fast_mode", enabled: true }], nextCursor: null,
  } });
  else if (method === "thread/start" || method === "thread/resume") send({ id, result: {
    cwd: params.cwd, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
    model: params.model ?? "gpt-6.3-astra", modelProvider: "openai", serviceTier: "priority",
    reasoningEffort: params.config?.model_reasoning_effort ?? "persistent",
    thread: { id: threadId, cwd: process.cwd(), status: { type: "idle" }, turns: [] },
    sandbox: { type: "readOnly", networkAccess: false }
  } });
  else if (method === "turn/start") {
    const text = params.input[0].text;
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } });
    if (text === "wait") continue;
    if (text === "fail") process.exit(2);
    const item = { id: "item", type: "agentMessage", text: "reply: " + text };
    send({ method: "turn/plan/updated", params: { threadId, turnId: "turn", plan: [{ status: "inProgress" }] } });
    send({ method: "item/completed", params: { threadId, turnId: "turn", item: {
      type: "commandExecution", id: "call", status: "completed", exitCode: 0 } } });
    if (text !== "change effort only") {
      send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex",
        primary: { usedPercent: 23, resetsAt: Math.floor(Date.now() / 1000) + 3600, windowDurationMins: 300 } } } });
      send({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn",
        tokenUsage: { modelContextWindow: text === "force Standard" ? null : 100000,
          last: { inputTokens: 2000, outputTokens: 100, cachedInputTokens: 1000, totalTokens: 2100 },
          total: { inputTokens: 50000, outputTokens: 100, cachedInputTokens: 40000, totalTokens: 50100 } } } });
    }
    send({ method: "item/completed", params: { threadId, turnId: "turn", item } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn", status: "completed" } } });
  } else if (id != null) send({ id, error: { code: -32601, message: "Unknown method" } });
}
`, { mode: 0o700 });
  execFileSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("sdk-run.ts", import.meta.url)), scenario], {
    cwd, timeout: 30_000, env: { HOME: cwd, PATH: cwd, PI_SDK: process.env.PI_SDK, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
  });
}
