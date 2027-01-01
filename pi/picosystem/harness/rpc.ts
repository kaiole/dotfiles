import type { Child } from "./child.ts";
import { Failure } from "./turn.ts";

export class Unsupported extends Error {}

export class RpcError extends Failure {
  readonly code: number;
  constructor(code: number) {
    super("Native CLI rejected the request. Check its version and sign-in outside Pi.");
    this.code = code;
  }
}

interface Handlers {
  notify(method: string, params: unknown): void;
  request(method: string, params: unknown, id: Id): Promise<unknown>;
}

type Id = string | number;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validId(id: unknown): id is Id {
  return typeof id === "string" ? id.length > 0 && id.length <= 512 : Number.isSafeInteger(id);
}
const invalid = () => new Failure("Invalid native CLI protocol message.");
const stopped = () => new Failure("Native CLI stopped during a request.");

/** Bidirectional JSON-RPC. Codex can omit the version on inbound messages. */
export function rpc(child: Child, handlers: Handlers) {
  let next = 1;
  const pending = new Map<number, { method: string; resolve(value: unknown): void; reject(error: Failure): void }>();
  const callbacks = new Map<Id, { method: string }>();
  child.signal.addEventListener("abort", () => {
    for (const call of pending.values()) call.reject(stopped());
    pending.clear();
    callbacks.clear();
  }, { once: true });

  async function answer(id: Id, method: string, params: unknown) {
    const call = { method };
    callbacks.set(id, call);
    let reply;
    try {
      const result = await handlers.request(method, params, id);
      reply = { result: result ?? null };
    } catch (error) {
      reply = { error: error instanceof Unsupported
        ? { code: -32601, message: "Method not found" }
        : { code: -32603, message: "Request failed" } };
    }
    if (callbacks.get(id) !== call) return; // Already cancelled, even if the ID was reused.
    callbacks.delete(id);
    if (!child.signal.aborted) child.send({ jsonrpc: "2.0", id, ...reply });
  }

  child.onMessage(packet => {
    if (child.signal.aborted) return; // stdout may still drain after launcher exit
    if (!object(packet) || ("jsonrpc" in packet && packet.jsonrpc !== "2.0")) throw invalid();
    const { id, method, params, error } = packet;
    // Server-initiated requests can use the very same id as a pending call.
    if ("method" in packet) {
      if (typeof method !== "string" || !method || method.length > 512 || "result" in packet || "error" in packet
        || (params != null && typeof params !== "object")) throw invalid();
      if (!("id" in packet)) return handlers.notify(method, params);
      if (!validId(id) || callbacks.has(id) || callbacks.size >= 16) throw invalid();
      // A failed pipe write already stops the transport. Never leak rejected
      // callback promises or an exception message back to the native agent.
      void answer(id, method, params).catch(() => {});
      return;
    }
    if (typeof id !== "number" || "params" in packet || ("result" in packet) === ("error" in packet)) throw invalid();
    const call = pending.get(id);
    if (!call) throw invalid();
    if ("error" in packet) {
      if (!object(error) || typeof error.code !== "number" || !Number.isSafeInteger(error.code)) throw invalid();
      call.reject(new RpcError(error.code));
    } else call.resolve(packet.result);
    pending.delete(id);
  });

  return {
    // Dispatch may process more packets from the same stdout chunk before
    // a request's awaiting continuation runs.
    pending(method: string) {
      for (const call of pending.values()) if (call.method === method) return true;
      return false;
    },
    request(method: string, params: unknown): Promise<unknown> {
      const call = new Promise<unknown>((resolve, reject) => {
        if (child.signal.aborted) throw stopped();
        const id = next++;
        pending.set(id, { method, resolve, reject });
        try { child.send({ jsonrpc: "2.0", id, method, params }); }
        catch { pending.delete(id); reject(stopped()); }
      });
      // A best-effort interrupt may be deliberately unobserved.
      void call.catch(() => {});
      return call;
    },
    // Interrupt runs synchronously just before the child connection closes.
    // A dialog's eventual answer would be too late to resolve the request.
    cancelRequests(method: string, result: unknown) {
      for (const [id, call] of callbacks) {
        if (call.method !== method) continue;
        callbacks.delete(id);
        child.send({ jsonrpc: "2.0", id, result });
      }
    },
    notify(method: string, params: unknown) {
      if (child.signal.aborted) throw stopped();
      child.send({ jsonrpc: "2.0", method, params });
    },
  };
}
