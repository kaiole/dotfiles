import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Only the host supplied by pi-check; sandbox even the SDK import. No CLI
// except our fixture is on PATH, no inherited credentials or real agent dir.
test("installed Pi: TUI input → native stream → transcript; reject utility, transformed, restricted and queued calls", {
  skip: !process.env.PI_SDK, timeout: 35_000,
}, t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "harness-sdk-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  mkdirSync(agent);
  writeFileSync(join(cwd, "codex"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = packet => console.log(JSON.stringify(packet));
const threadId = "test-thread";
appendFileSync("launches", "codex\\n");
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync("requests", line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start" || method === "thread/resume") send({ id, result: {
    ...params, thread: { id: threadId, cwd: process.cwd(), status: { type: "idle" }, turns: [] },
    sandbox: { type: "readOnly", networkAccess: false }
  } });
  if (method === "turn/start") {
    const text = params.input[0].text;
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } });
    if (text === "wait") continue;
    if (text === "fail") process.exit(2);
    const item = { id: "item", type: "agentMessage", text: "reply: " + text };
    send({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn",
      tokenUsage: { total: { inputTokens: 50000, outputTokens: 100, cachedInputTokens: 40000, totalTokens: 50100 } } } });
    send({ method: "item/completed", params: { threadId, turnId: "turn", item } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn", status: "completed" } } });
  }
}
`, { mode: 0o700 });
  execFileSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("sdk-run.ts", import.meta.url))], {
    cwd, timeout: 30_000, env: { HOME: cwd, PATH: cwd, PI_SDK: process.env.PI_SDK, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
  });
});
