import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Outcome } from "./run.ts";

/** Standalone workers only. Threads owns both receipt and continuation for leased workers. */
export function standaloneResults(pi: ExtensionAPI) {
  // Pi retains the details object in the session entry. Each invocation has
  // its own, even two completions of the same worker in one tool batch.
  const outstanding = new Set<unknown>();
  let reply: Outcome["details"] | undefined;
  let unsubscribe: (() => void) | undefined;

  function pending(ctx: ExtensionContext) {
    // The non-triggering append bypasses extension message_start/end hooks.
    // Conversely an idle message_start precedes persistence. Check the log
    // only while we're waiting for a receipt.
    if (outstanding.size) {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom_message" && entry.customType === "subagent-result") outstanding.delete(entry.details);
      }
    }
    return outstanding.size > 0;
  }

  function disarm() {
    reply = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function resume(event: AgentBeforeSettleEvent, ctx: ExtensionContext) {
    if (!reply) return;
    disarm();
    if (ctx.signal?.aborted || event.outcome !== "completed" || !event.context.canContinue) return;
    const last = event.context.contextMessages.filter(m => m.role === "assistant").at(-1);
    if (last?.role === "assistant" && (last.stopReason === "stop" || last.stopReason === "toolUse")) {
      return { continue: true };
    }
  }

  pi.on("turn_start", (_event, ctx) => {
    // A result can arrive before Pi's startup flush or inside a boundary
    // already being dispatched. A natural request sees any flushed batch.
    if (!outstanding.size && !reply) return;
    pending(ctx);
    if (reply && !outstanding.has(reply)) disarm();
  });
  pi.on("agent_settled", (_event, ctx) => {
    disarm();
    pending(ctx);
  });

  function deliver(ctx: ExtensionContext, { text, details }: Outcome) {
    const respond = details.status !== "cancelled" && !ctx.signal?.aborted;
    const triggerTurn = respond && ctx.isIdle();
    outstanding.add(details);
    // Esc clears steering before abort. While busy, Pi appends non-triggering
    // messages after the tool batch (also on abort), outside that queue.
    pi.sendMessage({ customType: "subagent-result", content: text, display: true, details }, { triggerTurn });
    if (triggerTurn || !respond) return;

    // One request covers the batch if no natural turn saw it. Unlike a
    // turn_end decision, Pi suppresses this continuation even if Esc arrives
    // while a later boundary handler is still running.
    reply = details;
    unsubscribe ??= pi.on("agent_before_settle", resume);
  }

  return { deliver, pending, clear() { disarm(); outstanding.clear(); } };
}
