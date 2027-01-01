import assert from "node:assert/strict";
import test from "node:test";
import { claude } from "../claude.ts";
import type { Run } from "../child.ts";
import { Failure, type Turn } from "../turn.ts";

const id = "5e15af00-fa38-448a-bf04-2558b2ea7135";
const other = "953c9010-76c6-4a47-ac06-abdd18d18aa2";
const init = { type: "system", subtype: "init", session_id: id, cwd: "/project", permissionMode: "dontAsk",
  tools: ["Read", "Glob", "Grep"], mcp_servers: [] };
const success = { type: "result", subtype: "success", is_error: false, session_id: id, result: "Hello!", stop_reason: "end_turn" };
const event = (type: string, fields = {}) => ({ type: "stream_event", parent_tool_use_id: null, session_id: id, event: { type, ...fields } });
const start = event("message_start", { message: { role: "assistant" } });
const stop = event("message_stop");
const delta = (text: string) => event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
const begin = (content_block: object) => event("content_block_start", { index: 0, content_block });
const end = event("content_block_stop", { index: 0 });
const text = begin({ type: "text", text: "" });
const snapshot = { type: "assistant", session_id: id, message: { content: [{ type: "text", text: "Hello!" }] } };

function fixture(packets: unknown[], options: Partial<Turn> = {}, exited = Promise.resolve()) {
  const input: string[] = [], args: string[] = [], deltas: string[] = [], status: string[] = [];
  const turn: Turn = {
    cwd: "/project", text: "--resume recent\n🔎 'literal'\n", signal: new AbortController().signal,
    delta: t => deltas.push(t), status: s => status.push(s), confirm: async () => assert.fail(), ...options,
  };
  const fake: Run = (command, argv, request, work) => {
    assert.equal(command, "claude");
    assert.equal(request, turn);
    args.push(...argv);
    let receive: (packet: unknown) => void;
    return work({
      signal: turn.signal, exited, send: () => assert.fail(), onCancel() {},
      onMessage(fn) { receive = fn; },
      input(prompt) { input.push(prompt); packets.forEach(receive); },
    });
  };
  const result = claude(turn, fake);
  return { result, input, args, deltas, status, turn };
}

test("Claude: literal stdin, restricted argv, public deltas once across tool rounds and final usage", async () => {
  const f = fixture([
    init, start, begin({ type: "thinking" }),
    event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "hidden" } }), end,
    event("content_block_start", { index: 1, content_block: { type: "text", text: "Checking" } }),
    event("content_block_stop", { index: 1 }),
    event("content_block_start", { index: 2, content_block: { type: "tool_use", name: "Grep" } }),
    event("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: "hidden" } }),
    event("content_block_stop", { index: 2 }), stop,
    { type: "user", session_id: id, message: { content: [{ type: "tool_result", content: "hidden" }] } },
    { type: "rate_limit_event", session_id: id, details: "hidden" },
    start, text, delta("Hel"), { ...delta("hidden"), parent_tool_use_id: "nested" }, delta("lo!"),
    snapshot, end, event("message_delta"), stop,
    { ...success, usage: { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 } },
  ]);
  assert.deepEqual(f.deltas, ["Checking", "\n\nHel", "lo!"]);
  assert.deepEqual(await f.result, { id, usage: { input: 10, output: 12, cacheRead: 5, cacheWrite: 3 } });
  assert.deepEqual(f.input, [f.turn.text]);
  assert.deepEqual(f.status, ["Searching files"]);
  assert.deepEqual(f.args, ["-p", "--safe-mode", "--restricted", "--strict-mcp-config", "--no-chrome",
    "--disable-slash-commands", "--prompt-suggestions", "false", "--tools", "Read,Glob,Grep", "--permission-mode", "dontAsk",
    "--permission-prompts", "none", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
});

test("Claude: exact resume and alias; terminal fallback waits for clean exit", async () => {
  let exit!: () => void;
  const done = new Promise<void>(resolve => { exit = resolve; });
  const f = fixture([init, snapshot, { ...success, usage: { input_tokens: -1, output_tokens: 12 } }],
    { resume: id, model: "sonnet" }, done);
  assert.deepEqual(f.args.slice(-4), ["--resume", id, "--model", "sonnet"]);
  assert.deepEqual(f.deltas, []);
  exit();
  assert.deepEqual(await f.result, { id, usage: undefined });
  assert.deepEqual(f.deltas, ["Hello!"]);
  const bad = fixture([init, success], {}, Promise.reject(new Failure("nonzero exit")));
  await assert.rejects(bad.result, /nonzero exit/);
  assert.deepEqual(bad.deltas, []);
});

test("Claude: no launch with ambiguous resume or option-like model", async () => {
  for (const opts of [{ resume: "last" }, { resume: "" }, { model: "--continue" }, { model: "a b" }]) {
    const f = fixture([], opts);
    await assert.rejects(f.result, Failure);
    assert.deepEqual(f.args, []);
  }
});

test("Claude: reject wrong session, cwd, tool exposure, permission mode or control requests", async () => {
  await assert.rejects(fixture([init, success], { resume: other }).result, Failure);
  for (const update of [{ cwd: "/elsewhere" }, { tools: ["Read", "Bash"] },
    { mcp_servers: ["external"] }, { permissionMode: "auto" }]) {
    await assert.rejects(fixture([{ ...init, ...update }, success], { resume: id }).result, Failure);
  }
  for (const p of [init, { ...start, session_id: other }, { type: "control_request", session_id: id },
    { type: "system", subtype: "status", permissionMode: "auto", session_id: id }]) {
    await assert.rejects(fixture([init, p, success]).result, Failure);
  }
});

test("Claude: reject ambiguous, partial and unsuccessful turns; never echo errors or synthetic messages", async () => {
  for (const packets of [[], [success], [init], [init, success, success], [init, start, text, delta("Hel"), success],
    [init, start, begin({ type: "thinking" }), delta("hidden"), end, stop, success],
    [init, start, begin({ type: "tool_use", name: "Bash" }), end, stop, success],
    [init, { ...snapshot, error: "hidden" }, success], [init, { ...success, session_id: other }],
    [init, { ...snapshot, message: { model: "<synthetic>" } }, { ...success, result: "hidden" }],
    ...[{ is_error: true }, { is_error: undefined }, { stop_reason: "max_tokens" }, { subtype: "error_max_turns" },
      { parent_tool_use_id: "nested" }, { isReplay: true }]
      .map(fields => [init, snapshot, { ...success, ...fields, result: "hidden" }]),
  ]) {
    const f = fixture(packets);
    await assert.rejects(f.result, (e: unknown) => e instanceof Failure && !e.message.includes("hidden"));
    assert.ok(!f.deltas.join("").includes("hidden"));
  }
});
