import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Loaded explicitly by workerArgs, never by the coordinator. Even with an
// explicit provider, Pi's CLI accepts fuzzy IDs and clamps thinking levels.
// Its print mode catches extension errors and proceeds, so fail the worker
// process itself before even startup compaction can issue a request.
export default function workerSelection(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT !== "1") return;
  const argument = (name: string) => process.argv[process.argv.indexOf(name) + 1];
  const provider = argument("--provider"), model = argument("--model"), thinking = argument("--thinking");
  function verify(ctx: ExtensionContext) {
    const active = ctx.model;
    if (active?.provider === provider && `${provider}/${active.id}` === model &&
        ctx.modelRegistry.find(provider, active.id) && pi.getThinkingLevel() === thinking) return;
    writeSync(2, `Worker selection mismatch: expected ${model} ${thinking}, got ${active?.provider}/${active?.id} ${pi.getThinkingLevel()}\n`);
    process.exit(1);
  }
  pi.on("session_start", (_, ctx) => verify(ctx));
  pi.on("agent_start", (_, ctx) => verify(ctx));
}
