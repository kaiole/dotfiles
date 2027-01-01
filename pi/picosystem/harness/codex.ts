import { run, type Run } from "./child.ts";
import { rpc, RpcError, Unsupported } from "./rpc.ts";
import { Failure, validId, type Result, type Turn } from "./turn.ts";

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const fields = (value: unknown): Fields => isObject(value) ? value : {};
const policy = { approvalPolicy: "on-request", approvalsReviewer: "user" };
const incomplete = () => new Failure("Codex did not complete this turn. Check the Codex CLI outside Pi.");

function verify(settings: Fields, sandbox: Fields, turn: Turn) {
  if (settings.cwd !== turn.cwd || settings.approvalPolicy !== policy.approvalPolicy ||
      settings.approvalsReviewer !== policy.approvalsReviewer || sandbox.type !== "readOnly" ||
      sandbox.networkAccess !== false || Object.keys(sandbox).length !== 2 || (turn.model && settings.model !== turn.model)) {
    throw new Failure("Codex did not confirm the directory, model and read-only approval settings.");
  }
}

// Show the entire operation or decline. A reason, parsed command actions or a
// path alone are not enough. Quoting keeps whitespace and escapes unambiguous.
interface Review { title: string; details: string; command?: string }
function review(item: Fields, cwd: string): Review | undefined {
  if (item.status !== "inProgress" || !/^[ -~]{1,180}$/.test(cwd)) return;
  const directory = `Directory: ${JSON.stringify(cwd)}`;
  if (item.type === "commandExecution") {
    if (item.cwd !== cwd || typeof item.command !== "string" || !item.command.trim() ||
        !/^[ -~]{1,180}$/.test(item.command) || item.pluginId != null || item.scriptPath != null ||
        (item.source !== "agent" && item.source !== "unifiedExecStartup")) return;
    return { title: "Allow Codex to run outside the read-only sandbox once?", command: item.command,
      details: `${directory}\nCommand: ${JSON.stringify(item.command)}\nMay write files and access the network.` };
  }
  if (item.type !== "fileChange" || !Array.isArray(item.changes) || !item.changes.length) return;
  let details = directory;
  for (const change of item.changes) {
    const { path, kind, diff } = fields(change);
    const action = fields(kind).type;
    if ((action !== "add" && action !== "delete" && action !== "update") ||
        Object.entries(fields(kind)).some(([key, value]) => key !== "type" && value != null) ||
        typeof path !== "string" || !/^[ -~]{1,180}$/.test(path) ||
        typeof diff !== "string" || !/^[ -~\n\t]{1,400}$/.test(diff)) return;
    details += `\n${action} ${JSON.stringify(path)}\nDiff: ${JSON.stringify(diff)}`;
    if (details.length > 480) return;
  }
  return { title: "Allow Codex to apply this file change once?", details };
}

// v2 has separate, broader decisions for policy amendments. We never return
// them. Reject network, remote environment, grantRoot and unknown requests.
const baseKeys = ["threadId", "turnId", "itemId", "startedAtMs", "reason"];
const commandKeys = [...baseKeys, "kind", "command", "cwd", "commandActions", "approvalId", "proposedExecpolicyAmendment"];
function matches(r: Review, method: string, p: Fields, cwd: string) {
  const command = method === "item/commandExecution/requestApproval";
  const keys = command ? commandKeys : baseKeys;
  if (Object.entries(p).some(([key, value]) => value != null && !keys.includes(key))) return false;
  return command ? !!r.command && p.kind === "command" && p.command === r.command && p.cwd === cwd : !r.command;
}

// The total is cumulative across native turns. On resume neither that nor
// `last` (one model call, possibly one of many) is a reliable per-turn count.
function usage(value: unknown): Result["usage"] {
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite = 0, totalTokens } = fields(fields(value).total);
  if (typeof input === "number" && typeof output === "number" && typeof cacheRead === "number" &&
      typeof cacheWrite === "number" && [input, output, cacheRead, cacheWrite, totalTokens].every(Number.isSafeInteger) &&
      cacheRead >= 0 && cacheWrite >= 0 && input >= cacheRead && output >= 0 && totalTokens === input + output + cacheWrite) {
    return { input: input - cacheRead, output, cacheRead, cacheWrite };
  }
}

export async function codex(turn: Turn, launch: Run = run): Promise<Result> {
  if ((turn.resume !== undefined && !validId(turn.resume)) || (turn.model !== undefined && !validId(turn.model))) {
    throw new Failure("Invalid Codex thread or model ID.");
  }
  return launch("codex", ["app-server", "--stdio"], turn, async child => {
    let threadId: string | undefined, turnId: string | undefined;
    let finished = false, displayed = false, answered = false;
    let reviewing: { itemId: string; requestId: string | number } | undefined;
    let complete!: () => void;
    const terminal = new Promise<void>(resolve => { complete = resolve; });
    const active = () => !finished && !turn.signal.aborted && !child.signal.aborted;
    const reviews = new Map<string, Review | undefined>();
    const messages = new Map<string, string>();
    let writing: { id: string; text: string; phase: unknown } | undefined;
    let tokens: Result["usage"];

    function message(item: Fields, end: boolean) {
      const id = item.id;
      const display = fields(fields(item.moderation).display).mode;
      if (!validId(id) || (display != null && display !== "show")) throw incomplete();
      if (messages.has(id)) { // turn/completed may repeat item/completed
        if (!end || messages.get(id) !== item.text) throw incomplete();
        return;
      }
      if (writing && writing.id !== id) throw incomplete();
      writing ??= { id, text: "", phase: item.phase };
      if (!end) return;
      if (typeof item.text !== "string" || !item.text.startsWith(writing.text)) throw incomplete();
      append(item.text.slice(writing.text.length));
      if (item.text.trim()) {
        displayed = true;
        // Legacy models may omit the phase. Explicit progress is not a final answer.
        const phase = item.phase ?? writing.phase;
        if (phase == null || phase === "final_answer") answered = true;
      }
      messages.set(id, item.text);
      writing = undefined;
    }
    function append(text: string) {
      if (!writing || !text) return;
      if (!writing.text && displayed) turn.delta("\n\n");
      writing.text += text;
      turn.delta(text);
    }

    function consume(method: string, p: Fields) {
      if (!active()) return;
      const t = fields(p.turn);
      const id = method === "turn/completed" ? t.id : p.turnId;
      if (!validId(id)) throw incomplete();
      if (id !== turnId) return;
      switch (method) {
        case "error":
          if (p.willRetry !== true) throw incomplete();
          break;
        case "model/rerouted":
          if (turn.model && p.toModel !== turn.model) throw new Failure("Codex rerouted the selected model.");
          break;
        case "thread/tokenUsage/updated":
          if (!turn.resume) tokens = usage(p.tokenUsage);
          break;
        case "item/started":
        case "item/completed": {
          const item = fields(p.item);
          const end = method === "item/completed";
          if (item.type === "agentMessage") message(item, end);
          else if (item.type === "commandExecution" || item.type === "fileChange") {
            if (validId(item.id) && (reviews.has(item.id) || reviews.size < 256)) {
              reviews.set(item.id, end || reviews.has(item.id) ? undefined : review(item, turn.cwd));
            }
            if (!end) turn.status(item.type === "fileChange" ? "File change" : "Command");
          } else if (!end && (item.type === "mcpToolCall" || item.type === "webSearch" || item.type === "collabAgentToolCall")) {
            turn.status("Tool activity");
          }
          break;
        }
        case "item/fileChange/patchUpdated":
          if (validId(p.itemId) && reviews.has(p.itemId)) reviews.set(p.itemId, undefined);
          break;
        case "item/agentMessage/delta":
          if (writing && p.itemId === writing.id) {
            if (typeof p.delta !== "string") throw incomplete();
            append(p.delta);
          }
          break;
        case "turn/completed":
          if (t.status !== "completed" || t.error != null || reviewing) throw incomplete();
          // Only full (the legacy default) carries authoritative message snapshots.
          if ((t.itemsView === undefined || t.itemsView === "full") && Array.isArray(t.items)) {
            for (const item of t.items) if (fields(item).type === "agentMessage") message(item, true);
          }
          if (writing || !answered) throw incomplete();
          finished = true;
          complete();
      }
    }

    // Notifications can precede the turn/start response, even in one stdout
    // chunk. Do not display text or ask for permission until both IDs bind.
    const early: [string, Fields][] = [];
    const peer = rpc(child, {
      notify(method, params) {
        const p = fields(params);
        if (!active() || (threadId && p.threadId !== threadId)) return;
        if (method === "thread/settings/updated") {
          const settings = fields(p.threadSettings);
          verify(settings, fields(settings.sandboxPolicy), turn);
        } else if (method === "thread/closed" || (!threadId && method === "turn/started")) {
          throw incomplete();
        } else if (method === "thread/status/changed") {
          const status = fields(p.status).type;
          if (status === "systemError" || (!threadId && status === "active")) throw incomplete();
        } else if (method === "serverRequest/resolved" && reviewing) {
          // Only an unambiguously different callback can resolve without revoking this review.
          const id = p.requestId;
          const valid = typeof id === "string" ? id.length > 0 && id.length <= 512 : Number.isSafeInteger(id);
          if (!valid || id === reviewing.requestId) reviews.set(reviewing.itemId, undefined);
        } else if (threadId && (method === "turn/completed" || method === "error" || method === "model/rerouted" ||
            method === "thread/tokenUsage/updated" ||
            method === "item/started" || method === "item/completed" || method === "item/agentMessage/delta" ||
            method === "item/fileChange/patchUpdated")) {
          if (turnId) consume(method, p);
          else if (early.length < 256) early.push([method, p]);
          else throw incomplete();
        }
      },
      async request(method, params, requestId) {
        switch (method) {
          case "item/permissions/requestApproval": return { permissions: {}, scope: "turn" };
          case "item/tool/requestUserInput": return { answers: {} };
          case "item/tool/call": return { contentItems: [], success: false };
          case "mcpServer/elicitation/request": return { action: "decline", content: null, _meta: null };
          case "applyPatchApproval": case "execCommandApproval": return { decision: "abort" };
          case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval": break;
          default: throw new Unsupported();
        }
        const p = fields(params), id = p.itemId;
        const no = { decision: "decline" };
        if (!active() || !turnId || p.threadId !== threadId || p.turnId !== turnId || !validId(id)) return no;
        const r = reviews.get(id);
        if (!r) return no;
        if (reviewing || !matches(r, method, p, turn.cwd)) {
          reviews.set(id, undefined);
          return no;
        }
        reviewing = { itemId: id, requestId };
        try {
          const ok = await turn.confirm(r.title, r.details);
          return ok === true && active() && reviews.get(id) === r ? { decision: "accept" } : no;
        } finally {
          reviews.set(id, undefined);
          reviewing = undefined;
        }
      },
    });

    async function request(method: string, params: Fields) {
      if (!active()) throw incomplete();
      try {
        const response = await peer.request(method, params);
        if (!isObject(response)) throw incomplete();
        return response;
      } catch (error) {
        if (error instanceof RpcError) throw new Failure("Codex rejected the request. Check its version, sign-in, model and thread outside Pi.");
        throw error;
      }
    }
    await request("initialize", {
      clientInfo: { name: "pi_harness", title: "Pi Harness", version: "1.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false, explicitGatewayOauth: true },
    });
    peer.notify("initialized", undefined);
    const settings = { ...policy, cwd: turn.cwd, sandbox: "read-only", ...(turn.model && { model: turn.model }) };
    const reply = turn.resume
      ? await request("thread/resume", { ...settings, threadId: turn.resume, excludeTurns: true })
      : await request("thread/start", settings);
    verify(reply, fields(reply.sandbox), turn);
    const thread = fields(reply.thread);
    if (!validId(thread.id) || (turn.resume && thread.id !== turn.resume) || thread.cwd !== turn.cwd ||
        (turn.model && thread.model != null && thread.model !== turn.model) || fields(thread.status).type !== "idle" ||
        thread.ephemeral === true || thread.parentThreadId != null ||
        thread.forkedFromId != null || (thread.turns != null && (!Array.isArray(thread.turns) || thread.turns.length))) {
      throw new Failure("Codex did not confirm an idle thread in this directory. Use /harness reset for a new thread.");
    }
    threadId = thread.id;
    child.onCancel(() => {
      if (turnId && !finished) void peer.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    });
    const start = fields((await request("turn/start", {
      threadId, input: [{ type: "text", text: turn.text, text_elements: [] }],
    })).turn);
    if (!validId(start.id) || start.status !== "inProgress" || start.error != null || !active()) throw incomplete();
    turnId = start.id;
    for (const [method, p] of early) consume(method, p);
    early.length = 0;
    await terminal;
    return { id: threadId, usage: tokens };
  });
}
