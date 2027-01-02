import { activity } from "./activity.ts";
import { initialize, validate } from "./catalog.ts";
import { run, type Run } from "./child.ts";
import { patch } from "./patch.ts";
import { rpc, Unsupported } from "./rpc.ts";
import { Failure, validId, type CodexInfo, type Result, type Turn } from "./turn.ts";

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
const commandFields = ["type", "id", "command", "cwd", "processId", "source", "status", "commandActions",
  "startedAtMs", "aggregatedOutput", "durationMs"];
function review(item: Fields, cwd: string): Review | undefined {
  if (item.status !== "inProgress" || !/^[ -~]{1,180}$/.test(cwd)) return;
  const directory = `Directory: ${JSON.stringify(cwd)}`;
  if (item.type === "commandExecution") {
    if (item.cwd !== cwd || typeof item.command !== "string" || !item.command.trim() ||
        !/^[ -~]{1,180}$/.test(item.command) || (item.source !== "agent" && item.source !== "unifiedExecStartup") ||
        Object.entries(item).some(([key, value]) => value != null && !commandFields.includes(key))) return;
    return { title: "Allow Codex to run outside the read-only sandbox once?", command: item.command,
      details: `${directory}\nCommand: ${JSON.stringify(item.command)}\nMay write files and access the network.` };
  }
  return patch(item, cwd);
}

// v2 has separate, broader decisions for policy amendments. We never return
// them. Reject network, remote environment, grantRoot and unknown requests.
const baseKeys = ["threadId", "turnId", "itemId", "startedAtMs", "reason"];
const commandKeys = [...baseKeys, "kind", "command", "cwd", "commandActions", "approvalId", "proposedExecpolicyAmendment"];
function matches(r: Review, method: string, p: Fields, cwd: string) {
  const command = method === "item/commandExecution/requestApproval";
  const keys = command ? commandKeys : baseKeys;
  if (!Number.isSafeInteger(p.startedAtMs) || (p.approvalId != null && !validId(p.approvalId)) ||
      Object.entries(p).some(([key, value]) => value != null && !keys.includes(key))) return false;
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

// Sparse, unsolicited account updates have no thread/turn ID. Keep just
// numeric windows for the main quota, never account, credit or plan data.
function limits(info: CodexInfo, value: unknown) {
  const data = fields(value);
  if (data.limitId != null && data.limitId !== "codex") return;
  for (const key of ["primary", "secondary"] as const) {
    const { usedPercent, resetsAt, windowDurationMins } = fields(data[key]);
    if (typeof usedPercent !== "number" || !Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        typeof resetsAt !== "number" || !Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 8.64e12) continue;
    const duration = typeof windowDurationMins === "number" && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0
      ? windowDurationMins : undefined;
    info.limits = { ...info.limits, [key]: { usedPercent, resetsAt, windowDurationMins: duration } };
  }
}

export async function codex(turn: Turn, launch: Run = run): Promise<Result> {
  if ((turn.resume !== undefined && !validId(turn.resume)) || (turn.model !== undefined && !validId(turn.model))) {
    throw new Failure("Invalid Codex thread or model ID.");
  }
  const { speed, effort } = turn.codex ?? {};
  if ((effort !== undefined && (!validId(effort) || effort === "default")) ||
      (speed !== undefined && !["standard", "fast", "ultrafast", "flex"].includes(speed))) {
    throw new Failure("Invalid Codex preferences. Check /harness settings.");
  }
  return launch("codex", ["app-server", "--stdio"], turn, async child => {
    let threadId: string | undefined, turnId: string | undefined;
    let sending = false, finished = false, displayed = false, answered = false;
    const info: CodexInfo = {};
    let rerouted: string | undefined;
    function publish() {
      // A per-turn route isn't the model setting for the next resume.
      if (turnId && active()) turn.onCodexInfo?.(rerouted ? { ...info, model: rerouted } : { ...info });
    }
    const progress = activity(turn, info);
    let loaded: { model: string; provider: string } | undefined;
    const preflight: [string, Fields][] = [];

    function configured(settings: Fields, value: unknown) {
      if (loaded && (settings.model !== loaded.model || settings.modelProvider !== loaded.provider)) {
        throw new Failure("Codex changed model or provider. Check /harness settings.");
      }
      if (effort && value !== effort) throw new Failure("Codex did not confirm the selected effort. Check /harness settings.");
      if (validId(settings.model)) info.model = settings.model;
      else delete info.model;
      if (validId(value)) info.effort = value;
      else delete info.effort;
      // This is the underlying thread tier, never confirmation of the turn's speed.
      if (validId(settings.serviceTier)) info.serviceTier = settings.serviceTier;
      else delete info.serviceTier;
    }
    function updated(method: string, p: Fields) {
      if (method === "thread/status/changed") {
        const status = fields(p.status).type;
        if (status === "systemError" || (!sending && status !== "idle")) throw incomplete();
        return;
      }
      const settings = fields(p.threadSettings);
      verify(settings, fields(settings.sandboxPolicy), turn);
      configured(settings, settings.effort);
      publish();
    }

    let reviewing: { itemId: string; requestId: string | number } | undefined;
    let complete!: () => void;
    const terminal = new Promise<void>(resolve => { complete = resolve; });
    const active = () => !finished && !turn.signal.aborted && !child.signal.aborted;
    // Tombstone used, changed and out-of-order IDs for the whole turn. Even
    // a second item/started with a different type cannot revive a review.
    const reviews = new Map<string, Review | undefined>();
    let ambiguous = false;
    function trackReview(id: unknown, item?: Fields) {
      if (ambiguous) return;
      if (!validId(id)) {
        // Invalidate even operations still buffered before turn/start binds.
        ambiguous = true;
        reviews.clear();
      } else if (reviews.has(id) || reviews.size < 256) {
        reviews.set(id, item && !reviews.has(id) ? review(item, turn.cwd) : undefined);
      }
    }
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
          if ((turn.model || loaded) && p.toModel !== (turn.model ?? loaded?.model)) throw new Failure("Codex rerouted the selected model.");
          if (validId(p.toModel)) {
            rerouted = p.toModel;
            publish();
          }
          break;
        case "turn/plan/updated":
        case "turn/diff/updated":
        case "thread/tokenUsage/updated":
          progress(method, p);
          if (method === "thread/tokenUsage/updated") {
            if (!turn.resume) tokens = usage(p.tokenUsage);
            publish();
          }
          break;
        case "item/started":
        case "item/completed": {
          const item = fields(p.item);
          const end = method === "item/completed";
          trackReview(item.id, !end && (item.type === "commandExecution" || item.type === "fileChange") ? item : undefined);
          if (item.type === "agentMessage") message(item, end);
          progress(method, p);
          break;
        }
        case "approval/declined":
        case "item/fileChange/patchUpdated":
          trackReview(p.itemId);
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
        if (!active()) return;
        if (method === "account/rateLimits/updated" && sending && p.threadId == null && p.turnId == null) {
          const previous = info.limits;
          limits(info, p.rateLimits);
          if (previous !== info.limits) publish();
          return;
        }
        if (threadId && p.threadId !== threadId) {
          // An unidentifiable operation change cannot safely be treated as
          // belonging to a different thread during a permission review.
          if (!validId(p.threadId)) {
            if (method === "thread/settings/updated" || method === "thread/status/changed") throw incomplete();
            if (method === "serverRequest/resolved" || method === "item/fileChange/patchUpdated" ||
                method === "item/started" || method === "item/completed") trackReview(undefined);
          }
          return;
        }
        if (method === "thread/settings/updated" || method === "thread/status/changed") {
          if (threadId) updated(method, p);
          else if (validId(p.threadId) && preflight.length < 256) preflight.push([method, p]);
          else throw incomplete();
        } else if (method === "thread/closed" || (!sending && (method === "turn/started" || method === "model/rerouted"))) {
          throw incomplete();
        } else if (method === "serverRequest/resolved" && reviewing) {
          // Only an unambiguously different callback can resolve without revoking this review.
          const id = p.requestId;
          const valid = typeof id === "string" ? id.length > 0 && id.length <= 512 : Number.isSafeInteger(id);
          if (!valid || id === reviewing.requestId) reviews.set(reviewing.itemId, undefined);
        } else if (sending && (method === "turn/completed" || method === "error" || method === "model/rerouted" ||
            method === "turn/plan/updated" || method === "turn/diff/updated" || method === "thread/tokenUsage/updated" ||
            method === "item/started" || method === "item/completed" || method === "item/agentMessage/delta" ||
            method === "item/fileChange/patchUpdated")) {
          if (turnId) consume(method, p);
          else if (early.length < 256) early.push([method, p]);
          else throw incomplete();
        }
      },
      async request(method, params, requestId) {
        const p = fields(params), id = p.itemId;
        // A declined callback before the start response also consumes its
        // operation, but only if the turn ID subsequently matches.
        if (sending && method.endsWith("/requestApproval")) {
          if (!validId(p.threadId) || !validId(p.turnId)) trackReview(id);
          else if (!turnId && p.threadId === threadId) {
            if (early.length < 256) early.push(["approval/declined", p]);
            else trackReview(id);
          }
        }
        switch (method) {
          case "item/permissions/requestApproval":
            if (turnId && p.threadId === threadId && p.turnId === turnId) trackReview(id);
            return { permissions: {}, scope: "turn" };
          case "item/tool/requestUserInput": return { answers: {} };
          case "item/tool/call": return { contentItems: [], success: false };
          case "mcpServer/elicitation/request": return { action: "decline", content: null, _meta: null };
          case "applyPatchApproval": case "execCommandApproval": return { decision: "abort" };
          case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval": break;
          default:
            if (turnId && p.threadId === threadId && p.turnId === turnId && validId(id)) trackReview(id);
            throw new Unsupported();
        }
        const no = { decision: "decline" };
        if (!active() || !turnId || p.threadId !== threadId || p.turnId !== turnId) return no;
        if (!validId(id)) { trackReview(id); return no; }
        const r = reviews.get(id);
        if (!r || reviewing || !matches(r, method, p, turn.cwd)) {
          trackReview(id);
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

    const request = await initialize(peer, active, !!speed);
    const settings = { ...policy, cwd: turn.cwd, sandbox: "read-only", ...(turn.model && { model: turn.model }),
      ...(effort && { config: { model_reasoning_effort: effort } }) };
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
    if (speed || effort) {
      // In 0.180.0 an explicit effort also bypasses restoring the saved
      // model. Never apply an override to a different model on resume.
      if (turn.resume && turn.loadedModel && reply.model !== turn.loadedModel) {
        throw new Failure("Codex changed the resumed model. Check /harness settings and reset before sending.");
      }
      if (!validId(reply.model) || !validId(reply.modelProvider) ||
          (thread.model != null && thread.model !== reply.model) ||
          (thread.modelProvider != null && thread.modelProvider !== reply.modelProvider) ||
          (effort && thread.reasoningEffort != null && thread.reasoningEffort !== effort)) {
        throw new Failure("Codex did not confirm the model, provider and effort. Check /harness settings.");
      }
      loaded = { model: reply.model, provider: reply.modelProvider };
    }
    configured(reply, reply.reasoningEffort);
    for (const [method, p] of preflight) if (p.threadId === threadId) updated(method, p);
    preflight.length = 0;
    const checked = loaded && await validate(request, threadId, loaded.model, loaded.provider, { speed, effort });
    if (checked) info.efforts = checked.efforts;
    const tier = checked?.tier;
    child.onCancel(() => {
      if (turnId && !finished) void peer.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    });
    sending = true;
    const start = fields((await request("turn/start", {
      threadId, input: [{ type: "text", text: turn.text, text_elements: [] }],
      ...(tier && { serviceTierForTurn: tier }),
    })).turn);
    if (!validId(start.id) || start.status !== "inProgress" || start.error != null || !active()) throw incomplete();
    turnId = start.id;
    publish();
    for (const [method, p] of early) consume(method, p);
    early.length = 0;
    await terminal;
    return { id: threadId, usage: tokens, codex: info };
  });
}
