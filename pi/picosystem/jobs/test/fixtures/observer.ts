import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Loaded before jobs so the test can finish the shell at a specific point
// in Pi's lifecycle. RPC stops forwarding agent events during shutdown.
export default function observer(pi: ExtensionAPI) {
  async function pause(ctx: ExtensionContext) {
    ctx.ui.notify("observer paused", "info");
    while (!existsSync("observer-release")) await delay(10);
  }
  let busy = false;
  let settling = false;
  pi.on("agent_before_settle", async (_event, ctx) => {
    if (!settling) return;
    settling = false;
    await pause(ctx);
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType !== "user") return;
    if (event.prompt === "PREPARE") return pause(ctx);
    busy = event.prompt === "BUSY_JOB";
    settling = ["SETTLING", "ERROR", "TRUNCATED"].includes(event.prompt);
  });
  pi.on("turn_start", (_event, ctx) => {
    if (!busy) return;
    busy = false;
    return pause(ctx);
  });
  pi.on("session_before_compact", (_event, ctx) => pause(ctx));
  pi.on("agent_start", () => appendFileSync("trace", "start\n"));
  pi.on("session_shutdown", async (event, ctx) => {
    appendFileSync("trace", "shutdown\n");
    if (event.reason === "new") await pause(ctx);
    else await delay(200);
  });
}
