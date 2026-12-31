import type { BoundaryState, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Message = Parameters<ExtensionAPI["sendMessage"]>[0];

/** Keep background results out of the steering queue: TUI Esc clears it. */
export function backgroundDelivery(pi: ExtensionAPI) {
  let running = false;
  let settling = false;
  let closed = false;
  let replacing = false;
  let unsubscribe: (() => void) | undefined;
  const pending: Message[] = [];
  // A sent message can still be waiting for its tool batch to finish.
  // Non-triggering messages are persisted without extension message_start.
  const sent = new Set<unknown>();
  function outstanding(ctx: ExtensionContext) {
    if (pending.length) return true;
    if (sent.size) {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom_message" && entry.customType === "job-result") sent.delete(entry.details);
      }
    }
    return sent.size > 0;
  }
  let idleCheck: NodeJS.Timeout | undefined;

  // Pi kills tracked children on signal, before awaiting shutdown hooks.
  function close() {
    closed = true;
    clearInterval(idleCheck);
    pending.length = 0;
    unsubscribe?.();
  }
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    process.on("SIGTERM", close);
    process.on("SIGHUP", close);
  });
  pi.on("session_shutdown", () => {
    close();
    process.off("SIGTERM", close);
    process.off("SIGHUP", close);
  });

  // Shutdown handlers run serially. An earlier one can be awaiting I/O
  // while we still receive completions in the outgoing session. Preflight
  // is cancellable, so suppress only auto-replies, not work or its history.
  const leaving = () => { replacing = true; flush(); };
  pi.on("session_before_switch", leaving);
  pi.on("session_before_fork", leaving);

  // Pi is already busy during prompt preparation, before agent_start.
  // Prefer agent_start. A failed preparation or cancelled tree navigation
  // has no completion hook, so also check for idle while results are held.
  function flush(aborted = false) {
    if (!pending.length) return;
    clearInterval(idleCheck);
    idleCheck = undefined;
    // Only the last message needs to request a response.
    while (pending.length) {
      const message = pending.shift()!;
      send(message, !aborted && !replacing && !pending.length);
    }
    pi.events.emit("jobs:delivery", { active: 0 });
  }
  pi.on("agent_start", (_event, ctx) => {
    // RPC follow-ups can fire input during teardown. Only a real new run
    // should restore replies after a cancelled switch, not queued text.
    if (!ctx.signal?.aborted) replacing = false;
    running = true;
    settling = false;
    flush();
  });
  // A new handler cannot join an already dispatched before-settle boundary.
  // Hold late results until the next attempt or the final idle notification.
  pi.on("agent_end", () => {
    running = false;
    settling = true;
  });
  pi.on("agent_settled", ({ aborted }) => {
    running = settling = false;
    unsubscribe?.();
    flush(aborted);
  });

  function deliver(ctx: ExtensionContext, message: Message, cancelled: boolean) {
    if (closed) return;
    const reply = !cancelled && !replacing;
    if (reply && !running && (settling || !ctx.isIdle())) {
      pending.push(message);
      if (!settling) idleCheck ??= setInterval(() => { if (!settling && ctx.isIdle()) flush(); }, 100);
      // The shell is done, but the handoff isn't.
      pi.events.emit("jobs:delivery", { active: pending.length });
    } else send(message, reply);
  }

  function send(message: Message, reply: boolean) {
    // While running, Pi persists non-triggering messages after the tool
    // batch, even on abort. Request continuation separately, not on Esc.
    sent.add(message.details);
    pi.sendMessage(message, { deliverAs: "steer", triggerTurn: reply && !running });
    if (!running || !reply || unsubscribe) return;

    // Only build boundary previews when there's a result to deliver. A result
    // arriving after the last turn_end can still catch agent_before_settle.
    function resume({ outcome, context }: BoundaryState, ctx: ExtensionContext) {
      if (unsubscribe !== dispose) return; // a previous boundary snapshot
      dispose();
      if (!closed && !replacing && !ctx.signal?.aborted && outcome === "completed" && context.canContinue) {
        return { continue: true };
      }
    }
    const offTurn = pi.on("turn_end", resume);
    const offSettle = pi.on("agent_before_settle", resume);
    function dispose() {
      offTurn();
      offSettle();
      unsubscribe = undefined;
    }
    unsubscribe = dispose;
  }

  return { deliver, outstanding, get closed() { return closed; } };
}
