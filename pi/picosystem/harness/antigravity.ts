import { run, type Run } from "./child.ts";
import { rpc, RpcError, Unsupported } from "./rpc.ts";
import { Failure, validId, type Result, type Turn } from "./turn.ts";

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

function object(value: unknown): Fields {
  if (!isObject(value)) throw new Failure("Invalid Antigravity ACP response.");
  return value;
}

function records(value: unknown): Fields[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw new Failure("Invalid Antigravity ACP options.");
  return value;
}

// ACP config options supersede the older modes/models fields. Match IDs, never display names.
function config(options: unknown, kind: "mode" | "model"): Fields | undefined {
  const fields = records(options ?? []);
  const matches = fields.filter(c => c.category === kind || c.id === kind || (kind === "mode" && c.id === "approval_mode"));
  const match = matches[0];
  if (match && (matches.length !== 1 || fields.some(c => c !== match && c.id === match.id) ||
      match.category === (kind === "mode" ? "model" : "mode"))) throw new Failure("Ambiguous Antigravity ACP options.");
  return match;
}

function selector(session: Fields, kind: "mode" | "model", value: string): string | undefined {
  const field = config(session.configOptions, kind);
  if (field) {
    const choices = records(field.options).flatMap(o => o.group === undefined ? [o] : records(o.options));
    if (field.type === "select" && validId(field.id) && choices.filter(o => o.value === value).length === 1) return field.id;
  } else {
    const mode = kind === "mode";
    const legacy = session[mode ? "modes" : "models"];
    const choices = isObject(legacy) ? records(legacy[mode ? "availableModes" : "availableModels"]) : [];
    if (choices.filter(o => o[mode ? "id" : "modelId"] === value).length === 1) return undefined;
  }
  throw new Failure(kind === "mode" ? "Antigravity did not offer the default approval mode."
    : "Antigravity did not offer this model. Use an exact ID or /harness model default.");
}

function once(options: unknown, kind: "allow_once" | "reject_once"): string | undefined {
  if (!Array.isArray(options) || !options.every(isObject)) return;
  const choices = options.filter(o => o.kind === kind);
  const id = choices[0]?.optionId;
  if (choices.length === 1 && validId(id) && options.filter(o => o.optionId === id).length === 1) return id;
}

function decision(optionId?: string) {
  return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
}

// Tool titles are not evidence of the operation. Only review simple, complete commands
// in this directory. Don't truncate, render controls, or display unrelated raw inputs.
function command(tool: Fields, cwd: string): string | undefined {
  const args = tool.rawInput;
  if (tool.kind !== "execute" || tool.status !== "pending" || !isObject(args) || args.cwd !== cwd ||
      tool.rawOutput != null || [tool.content, tool.locations].some(v => v != null && (!Array.isArray(v) || v.length)) ||
      Object.keys(args).length !== 2 || typeof args.command !== "string" || !args.command.trim() ||
      !/^[ -~]{1,180}$/.test(args.command) || !/^[ -~]{1,180}$/.test(cwd)) return;
  return `Directory: ${JSON.stringify(cwd)}\nCommand: ${JSON.stringify(args.command)}\nMay write files and access the network.`;
}

export async function antigravity(turn: Turn, launch: Run = run): Promise<Result> {
  if ((turn.resume !== undefined && !validId(turn.resume)) || (turn.model !== undefined && !validId(turn.model))) {
    throw new Failure("Invalid Antigravity session or model ID.");
  }
  return launch("agy", ["acp", "--process-per-session"], turn, async child => {
    let sessionId: string | undefined;
    let enforcing = false, reviewing = false, answered = false;
    const commands = new Map<string, string | undefined>();
    const active = (): boolean => peer.pending("session/prompt") && !turn.signal.aborted && !child.signal.aborted;
    const settingsChanged = () => new Failure("Antigravity did not retain the requested mode or model.");

    const peer = rpc(child, {
      notify(method, params) {
        // session/load replays old turns before responding. Never forward their events.
        if (!enforcing || method !== "session/update" || !isObject(params) || params.sessionId !== sessionId) return;
        const update = object(params.update);
        switch (update.sessionUpdate) {
          case "current_mode_update":
            if (update.currentModeId !== "default") throw settingsChanged();
            break;
          case "config_option_update":
            checkSettings(update.configOptions);
            break;
          case "agent_message_chunk": {
            if (!active()) return;
            const content = object(update.content);
            if (content.type !== "text" || typeof content.text !== "string") throw new Failure("Expected Antigravity text output.");
            const audience = isObject(content.annotations) ? content.annotations.audience : undefined;
            if (audience != null && (!Array.isArray(audience) || !audience.includes("user"))) return;
            if (content.text.trim()) answered = true;
            turn.delta(content.text);
            break;
          }
          case "tool_call":
          case "tool_call_update": {
            if (!active()) return;
            const id = update.toolCallId;
            if (validId(id) && (commands.has(id) || commands.size < 256)) {
              // Duplicate, changed, or completed calls cannot use an outstanding approval.
              commands.set(id, update.sessionUpdate === "tool_call" && !commands.has(id) ? command(update, turn.cwd) : undefined);
            }
            if (update.sessionUpdate === "tool_call") turn.status("Antigravity tool activity");
            break;
          }
        }
      },
      async request(method, params) {
        if (method !== "session/request_permission") throw new Unsupported();
        if (!active() || !isObject(params) || params.sessionId !== sessionId) return decision();
        const deny = once(params.options, "reject_once");
        const allow = once(params.options, "allow_once");
        const tool = params.toolCall;
        if (!isObject(tool) || !validId(tool.toolCallId)) return decision(deny);
        const id = tool.toolCallId;
        const details = commands.get(id);
        // A request may simply reference the pending toolCallId. If it supplies
        // details instead, require the complete command to match again.
        if (!details || !allow || reviewing || (Object.keys(tool).length > 1 && command(tool, turn.cwd) !== details)) {
          if (details) commands.set(id, undefined);
          return decision(deny);
        }
        reviewing = true;
        try {
          const yes = await turn.confirm("Allow this Antigravity command once?", details);
          if (!active()) return decision();
          return decision(yes === true && commands.get(id) === details ? allow : deny);
        } finally {
          commands.set(id, undefined);
          reviewing = false;
        }
      },
    });

    async function request(method: string, params: Fields) {
      turn.signal.throwIfAborted();
      child.signal.throwIfAborted();
      const reply = object(await peer.request(method, params));
      if ((sessionId && reply.sessionId !== undefined && reply.sessionId !== sessionId) ||
          (reply.cwd !== undefined && reply.cwd !== turn.cwd)) {
        throw new Failure("Antigravity ACP session or directory changed unexpectedly.");
      }
      return reply;
    }

    const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw new Failure("Antigravity ACP v1 is required.");
    const params = { cwd: turn.cwd, mcpServers: [] };
    let session: Fields;
    if (turn.resume) {
      const caps = object(init.agentCapabilities);
      const resume = isObject(caps.sessionCapabilities) && isObject(caps.sessionCapabilities.resume);
      if (!resume && caps.loadSession !== true) throw new Failure("Antigravity cannot resume this session. Use /harness reset.");
      sessionId = turn.resume;
      session = await request(resume ? "session/resume" : "session/load", { ...params, sessionId });
    } else {
      session = await request("session/new", params);
      if (!validId(session.sessionId)) throw new Failure("Invalid Antigravity session ID.");
      sessionId = session.sessionId;
    }

    const mode = selector(session, "mode", "default");
    const model = turn.model && selector(session, "model", turn.model);
    function checkSettings(options: unknown) {
      const current = config(options, "mode");
      const selected = config(options, "model");
      if ((mode && current?.id !== mode) || (current && current.currentValue !== "default") ||
          (model && selected?.id !== model) || (turn.model && selected && selected.currentValue !== turn.model)) throw settingsChanged();
    }
    if (turn.model) {
      if (model) {
        const reply = await request("session/set_config_option", { sessionId, configId: model, value: turn.model });
        if (config(reply.configOptions, "model")?.currentValue !== turn.model ||
            selector({ ...session, ...reply }, "mode", "default") !== mode) throw settingsChanged();
      } else {
        const reply = await request("session/set_model", { sessionId, modelId: turn.model });
        if (reply.currentModelId !== undefined && reply.currentModelId !== turn.model) throw settingsChanged();
      }
    }
    enforcing = true;
    if (mode) {
      const reply = await request("session/set_config_option", { sessionId, configId: mode, value: "default" });
      checkSettings(reply.configOptions);
    } else {
      const reply = await request("session/set_mode", { sessionId, modeId: "default" });
      if (reply.currentModeId !== undefined && reply.currentModeId !== "default") throw settingsChanged();
    }

    child.onCancel(() => {
      peer.notify("session/cancel", { sessionId });
      peer.cancelRequests("session/request_permission", decision());
    });
    const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: turn.text }] });
    if (turn.signal.aborted || child.signal.aborted || reviewing || !answered || result.stopReason !== "end_turn") {
      throw new Failure("Antigravity turn did not complete.");
    }
    return { id: sessionId };
  }).catch(error => {
    if (error instanceof RpcError && error.code === -32000) throw new Failure("Sign in with the Antigravity CLI outside Pi first.");
    throw error;
  });
}
