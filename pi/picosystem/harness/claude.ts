import { run, type Run } from "./child.ts";
import { Failure, validId, type Result, type Turn } from "./turn.ts";

const tools = ["Read", "Glob", "Grep"];
// --resume also accepts names. Never let a checkpoint become a search.
const sessionId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const invalid = () => new Failure("Unexpected Claude Code stream. Check the installed CLI version.");
const failed = () => new Failure("Claude Code did not finish. Check CLI sign-in, model and session.");
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function usage(value: unknown): Result["usage"] {
  if (!object(value)) return;
  const { input_tokens: input, output_tokens: output,
    cache_read_input_tokens: cacheRead = 0, cache_creation_input_tokens: cacheWrite = 0 } = value;
  if (count(input) && count(output) && count(cacheRead) && count(cacheWrite)) {
    return { input, output, cacheRead, cacheWrite };
  }
}

// One CLI turn can contain multiple Messages API responses separated by tools.
// Only stream root text blocks; assistant snapshots repeat them and can also
// contain synthetic CLI errors. The result carries just the final answer.
function textStream(turn: Turn) {
  let open = false, visible = false, latest = "";
  let block: { index: number; text: boolean } | undefined;

  function emit(text: unknown) {
    if (typeof text !== "string") throw invalid();
    if (!text) return;
    turn.delta(visible && !latest ? "\n\n" + text : text);
    latest += text;
    visible = true;
  }

  function event(e: unknown) {
    if (!object(e)) throw invalid();
    if (e.type === "message_start") {
      if (open || !object(e.message) || e.message.role !== "assistant" || e.message.model === "<synthetic>") throw invalid();
      open = true;
      latest = "";
      return;
    }
    if (!open) throw invalid();
    if (e.type === "message_stop" || e.type === "message_delta") {
      if (block) throw invalid();
      if (e.type === "message_stop") open = false;
      return;
    }
    if (e.type === "content_block_start") {
      const b = e.content_block;
      if (block || !count(e.index) || !object(b) || typeof b.type !== "string") throw invalid();
      block = { index: e.index, text: b.type === "text" };
      if (block.text) emit(b.text);
      else if (b.type === "tool_use") {
        if (typeof b.name !== "string" || !tools.includes(b.name)) throw invalid();
        turn.status(b.name === "Read" ? "Reading files" : "Searching files");
      } else if (b.type !== "thinking" && b.type !== "redacted_thinking") throw invalid();
      return;
    }
    if (!block || e.index !== block.index) throw invalid();
    if (e.type === "content_block_stop") {
      block = undefined;
      return;
    }
    if (e.type !== "content_block_delta" || !object(e.delta) || typeof e.delta.type !== "string") throw invalid();
    if (e.delta.type === "text_delta") {
      if (!block.text) throw invalid();
      emit(e.delta.text);
    }
  }

  function finish(text: string) {
    if (open || !text.trim()) throw invalid();
    if (text.startsWith(latest)) emit(text.slice(latest.length));
    else if (!latest.trimEnd().endsWith(text.trim())) throw invalid();
  }
  return { event, finish };
}

export async function claude(turn: Turn, launch: Run = run): Promise<Result> {
  const args = ["-p", "--safe-mode", "--restricted", "--strict-mcp-config", "--no-chrome",
    "--disable-slash-commands", "--prompt-suggestions", "false", "--tools", tools.join(","), "--permission-mode", "dontAsk",
    "--permission-prompts", "none", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (turn.resume !== undefined) {
    if (!sessionId(turn.resume)) throw new Failure("Invalid Claude Code session. Use /harness reset.");
    args.push("--resume", turn.resume);
  }
  if (turn.model !== undefined) {
    if (!validId(turn.model)) throw new Failure("Invalid Claude Code model.");
    args.push("--model", turn.model);
  }

  return launch("claude", args, turn, async child => {
    const text = textStream(turn);
    let id: string | undefined;
    let result: (Result & { answer: string }) | undefined;
    child.onMessage(p => {
      if (result || !object(p) || typeof p.type !== "string") throw invalid();
      if (p.error || p.type === "error" || (p.type === "assistant" && object(p.message) && p.message.model === "<synthetic>")) throw failed();
      if (p.type === "system" && p.subtype === "init") {
        if (id || !sessionId(p.session_id) || (turn.resume && p.session_id !== turn.resume)) throw invalid();
        if (p.cwd !== turn.cwd || p.permissionMode !== "dontAsk" || !Array.isArray(p.tools) ||
            !p.tools.every(t => tools.includes(t)) || !Array.isArray(p.mcp_servers) || p.mcp_servers.length) {
          throw new Failure("Claude Code did not confirm the expected workspace, tools and permissions.");
        }
        id = p.session_id;
        return;
      }
      if (p.type === "system" && p.permissionMode != null && p.permissionMode !== "dontAsk") throw invalid();
      if (p.type === "system" || p.type === "rate_limit_event" || p.type === "auth_status") return;
      if (!id || p.session_id !== id) throw invalid();
      if (p.type === "result") {
        if (p.parent_tool_use_id != null || p.isReplay || p.subtype !== "success" || p.is_error !== false ||
            typeof p.result !== "string" || (p.stop_reason != null && p.stop_reason !== "end_turn" &&
            p.stop_reason !== "stop_sequence")) throw failed();
        result = { id, usage: usage(p.usage), answer: p.result };
      } else if (p.type === "stream_event") {
        if (p.parent_tool_use_id == null && !p.isReplay) text.event(p.event);
      } else if (!["assistant", "user", "tool_progress", "tool_use_summary"].includes(p.type)) {
        throw invalid(); // No SDK control channel or permission callbacks in text-input mode.
      }
    });
    child.input(turn.text);
    await child.exited;
    if (!result) throw failed();
    const { answer, ...checkpoint } = result;
    text.finish(answer);
    return checkpoint;
  });
}
