import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Message = Parameters<ExtensionAPI["sendMessage"]>[0];

/** Keep background results out of the steering queue: TUI Esc clears it. */
export function backgroundDelivery(pi: ExtensionAPI, source: "jobs" | "delegate") {
  let running = false;
  let closed = false;
  let replacing = false;
  let unsubscribe: (() => void) | undefined;
  const pending: Message[] = [];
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
  function flush() {
    if (!pending.length) return;
    clearInterval(idleCheck);
    idleCheck = undefined;
    // Only the last message needs to request a response.
    while (pending.length) {
      const message = pending.shift()!;
      send(message, !replacing && !pending.length);
    }
    pi.events.emit(`${source}:delivery`, { active: 0 });
  }
  pi.on("agent_start", (_event, ctx) => {
    // RPC follow-ups can fire input during teardown. Only a real new run
    // should restore replies after a cancelled switch, not queued text.
    if (!ctx.signal?.aborted) replacing = false;
    running = true;
    flush();
  });
  pi.on("agent_settled", () => {
    running = false;
    unsubscribe?.();
  });

  function deliver(ctx: ExtensionContext, message: Message, cancelled: boolean) {
    if (closed) return;
    const reply = !cancelled && !replacing;
    if (reply && !running && !ctx.isIdle()) {
      pending.push(message);
      idleCheck ??= setInterval(() => { if (ctx.isIdle()) flush(); }, 100);
      // The shell/worker is done, but the handoff isn't.
      pi.events.emit(`${source}:delivery`, { active: pending.length });
    } else send(message, reply);
  }

  function send(message: Message, reply: boolean) {
    // While running, Pi persists non-triggering messages after the tool
    // batch, even on abort. Request continuation separately, not on Esc.
    pi.sendMessage(message, { deliverAs: "steer", triggerTurn: reply && !running });
    if (!running || !reply || unsubscribe) return;

    // Only build boundary previews when there's a result to deliver. A result
    // arriving after the last turn_end can still catch agent_before_settle.
    function resume({ outcome }: { outcome: string }) {
      unsubscribe?.();
      if (!closed && !replacing && outcome === "completed") return { continue: true };
    }
    const offTurn = pi.on("turn_end", resume);
    const offSettle = pi.on("agent_before_settle", resume);
    unsubscribe = () => {
      offTurn();
      offSettle();
      unsubscribe = undefined;
    };
  }

  return { deliver, get closed() { return closed; } };
}
