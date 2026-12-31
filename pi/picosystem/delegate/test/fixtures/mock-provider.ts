import { once } from "node:events";
import { existsSync, watch } from "node:fs";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Offline provider for the worker tests, loaded into real pi workers with -e. It echoes the user
 * messages; the last one picks other behavior: ERROR, EXIT3, HANG, WAIT, SLEEP, HUGE, PROMPT_CHECK, SPAWN.
 * BUSY keeps working while a background worker runs; JOIN waits explicitly.
 */
export default function (pi: ExtensionAPI) {
  // The tmux test must not submit /reload while the parent is still streaming.
  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.notify("Mock turn settled", "info");
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.mode !== "rpc" || event.messageType !== "user") return;
    // Pin cancellation to either side of Pi's startup flush, before
    // delegate's own handlers. Activity follows enqueueing the notice.
    const cancel = () => new Promise<void>((resolve) => {
      const off = pi.events.on("delegate:activity", () => { off(); resolve(); });
      pi.sendUserMessage("/subagents cancel mock-2", { expandPromptTemplates: true });
    });
    if (event.prompt === "FLUSHED") await cancel();
    if (event.prompt === "DEFERRED") {
      const off = pi.on("agent_start", () => { off(); return cancel(); });
    }
    if (event.prompt === "DUPLICATE" || event.prompt === "EXPANDED") {
      if (event.prompt === "EXPANDED") pi.sendUserMessage("earlier steer", { deliverAs: "steer" });
      pi.sendUserMessage("first steer", { deliverAs: "steer" });
      pi.sendUserMessage(event.prompt === "EXPANDED" ? "/again" : event.prompt, { deliverAs: "steer", expandPromptTemplates: true });
      await setImmediate();
    }
    if (event.prompt === "CLEARED_STEER") {
      pi.sendUserMessage("during startup", { deliverAs: "steer" });
      await setImmediate();
    }
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    pi.events.on("delegate:activity", (counts) => pi.appendEntry("activity", { counts, idle: ctx.isIdle() }));
    // Queue two completions of the same task around two steers in one batch.
    // Seed a real transcript before exercising the two synchronous spawn
    // failures. A task that has never run cannot be continued.
    pi.registerTool({
      name: "stage_queue", label: "Stage queue", description: "Test steering order",
      parameters: Type.Object({ abort: Type.Boolean() }),
      async execute(_id, { abort }, signal, _update, ctx) {
        const worker = { agent: "mock", model: "subagent-test/mock", thinking: "off", background: true };
        await ctx.executeTool("subagent", { ...worker, task: "HANG", name: "slow" }, { signal });
        await ctx.executeTool("subagent", { ...worker, task: "seed", name: "fast", background: false }, { signal });
        await ctx.executeTool("subagent_continue", { name: "fast", message: "bad\0first", background: true }, { signal });
        if (abort) {
          for (const name of ["late1", "late2"]) {
            await ctx.executeTool("subagent", { ...worker, name, task: "GATE" }, { signal });
          }
          // Finish two workers after the final turn_end but before agent_settled.
          const off = pi.on("agent_end", async () => {
            off();
            await new Promise<void>((resolve) => {
              const done = pi.events.on("delegate:activity", (counts) => {
                if ((counts as { active: number }).active === 1) { done(); resolve(); }
              });
              pi.appendEntry("ending", {});
            });
          });
        } else {
          pi.sendUserMessage("steer one", { deliverAs: "steer" });
          pi.sendUserMessage("steer two", { deliverAs: "steer" });
          await setImmediate(); // let Pi process the input hooks before the next completion
        }
        await ctx.executeTool("subagent_continue", { name: "fast", message: "bad\0second", background: true }, { signal });
        if (abort && signal && !signal.aborted) await once(signal, "abort");
        return { content: [{ type: "text", text: "Staged" }], details: {} };
      },
    });
  });
  // A longer provider prefix collides with a slash in another provider's ID.
  pi.registerProvider("subagent-test/nested", {
    api: "subagent-test-api", apiKey: "test-only", baseUrl: "http://unused.invalid",
    models: [{ id: "id", name: "collision", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
  pi.registerProvider("subagent-test", {
    api: "subagent-test-api", apiKey: "test-only", baseUrl: "http://unused.invalid",
    models: ["mock", "second", "nested/id", "gone-latest"].map((id) => ({
      id, name: `Offline ${id}`, reasoning: true, input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000,
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const users = context.messages.filter((m) => m.role === "user").map((m) =>
        typeof m.content === "string" ? m.content : m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n"));
      const last = users.at(-1) ?? "";
      const output: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "" }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "pending",
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
      };
      const respond = async () => {
        stream.push({ type: "start", partial: output });
        if (last === "EXIT3") process.exit(3);
        await delay(last === "HANG" ? 60_000 : last === "WAIT" ? 400 : 20, undefined, { signal: options?.signal });
        if (last === "GATE") {
          // The parent chooses when this worker may finish.
          const watcher = watch(".");
          try {
            while (!existsSync("release")) await once(watcher, "change", { signal: options?.signal });
          } finally { watcher.close(); }
        }
        if (last === "ERROR") throw new Error("Deliberate mock failure.");
        if (last === "PROMPT_CHECK") {
          const prompt = getCurrentSystemPrompt(context.messages);
          if (!prompt.includes("MOCK_PROFILE_BODY") || !prompt.includes("No human reads this session")) throw new Error("prompt.md was not appended.");
        }
        const toolResult = context.messages.at(-1)?.role === "toolResult" ? context.messages.at(-1) : undefined;
        const busy = users[0] === "BUSY";
        const join = users[0] === "JOIN" || users[0] === "ABORT_WAIT";
        const calls = context.messages.filter((m) => m.role === "toolResult").length;
        const seen = users.some((u) => u.includes("Echo: inner"));
        let toolCall: ToolCall | undefined;
        const tools = getCurrentTools(context.messages).map((t) => t.name).sort();
        if (last === "JOB" && !calls) {
          toolCall = { type: "toolCall", id: "job-call", name: "job", arguments: {
            name: "smoke", command: "while [ ! -f job-release ]; do sleep 0.05; done; echo 'job output'", timeout: 15,
          } };
        }
        if (last === "REVIEW" && !calls) {
          toolCall = { type: "toolCall", id: "diff", name: "git_diff", arguments: { base: "HEAD" } };
        }
        if (last === "RESEARCH" && toolResult?.role === "toolResult" && toolResult.isError) {
          throw new Error(`${toolResult.toolName} failed: ${JSON.stringify(toolResult.content).slice(0, 300)}`);
        }
        if (last === "RESEARCH" && calls < 2) {
          const name = calls === 0 ? "mcp__exa__web_search_exa" : "mcp__exa__web_fetch_exa";
          if (!tools.includes(name)) throw new Error(`Missing ${name} among ${tools}`);
          toolCall = { type: "toolCall", id: `exa-${calls}`, name, arguments: calls === 0
            ? { query: "Node.js native TypeScript type stripping", objective: "Find the official Node.js TypeScript docs", numResults: 2 }
            : { urls: ["https://nodejs.org/api/typescript.html"], maxCharacters: 2000 } };
        } else if ((users[0] === "QUEUE" || users[0] === "ABORT_QUEUE") && !calls) {
          toolCall = { type: "toolCall", id: "stage", name: "stage_queue", arguments: { abort: users[0] === "ABORT_QUEUE" } };
        } else if ((users[0] === "QUEUE" && calls < 4) || (users.some((u) => u.startsWith("CLEARED")) && calls === 1) ||
            (users[0] === "PAIR" && users.length > 1 && calls === 2) || (users.includes("DURING") && calls <= 2) ||
            (users[0] === "IDLE_HANG" && last === "first steer" && calls === 1) ||
            (users.includes("DRAIN") && users.filter((u) => u.includes("[subagent ")).length < 4 && calls < 6)) {
          toolCall = { type: "toolCall", id: `queue-${calls}`, name: "subagent_wait", arguments: {} };
        } else if ((last === "PAIR" && calls < 2) || ((busy || join || last === "IDLE" || last === "IDLE_HANG") && calls === 0)) {
          toolCall = { type: "toolCall", id: `bg-${calls}`, name: "subagent", arguments: {
            agent: "mock", model: "subagent-test/mock", thinking: "off", background: true,
            task: busy ? "inner" : last === "IDLE_HANG" || last === "PAIR" ? "HANG" : last === "ABORT_WAIT" ? "GATE" : "WAIT",
          } };
        } else if (join && calls === 1) toolCall = { type: "toolCall", id: "wait", name: "subagent_wait", arguments: {} };
        else if (busy && !seen && calls <= 20) toolCall = { type: "toolCall", id: `nap-${calls}`, name: "bash", arguments: { command: "sleep 0.5" } };
        else if (!busy && (last === "SLEEP" || last === "SPAWN") && !toolResult) {
          toolCall = last === "SLEEP"
            ? { type: "toolCall", id: "sleep-call", name: "bash", arguments: { command: "sleep 47.31" } }
            : { type: "toolCall", id: "spawn-call", name: "subagent", arguments: { agent: "mock", task: "inner", model: "subagent-test/mock", thinking: "off" } };
        }
        if (toolCall) {
          output.content = [toolCall];
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
          output.stopReason = "toolUse";
          stream.push({ type: "done", reason: "toolUse", message: output });
          return;
        }
        const answer = last === "PROFILES" ? getCurrentTools(context.messages).find((t) => t.name === "subagent")?.description ?? "absent"
          : last === "PROBE" || last === "RESEARCH" ? `${model.provider}/${model.id}:${options?.reasoning} ${tools.join(",")}`
          : busy ? (seen ? "Saw the result mid-run" : "Never saw the result")
          : last === "HUGE" ? Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n")
          : toolResult?.role === "toolResult" ? `Tool said: ${toolResult.content.map((p) => (p.type === "text" ? p.text : "")).join("")}`
          : `Echo: ${users.join(" | ")}`;
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        output.content[0] = { type: "text", text: answer };
        stream.push({ type: "text_delta", contentIndex: 0, delta: answer, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: answer, partial: output });
        output.stopReason = last === "TRUNCATED" ? "length" : "stop";
        // Below the model's limit Pi compacts and retries a length stop.
        if (output.stopReason === "length") {
          output.usage.output = model.maxTokens;
          output.usage.totalTokens = output.usage.input + output.usage.output;
        }
        stream.push({ type: "done", reason: output.stopReason, message: output });
      };
      void respond().catch((error) => {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
      }).finally(() => stream.end());
      return stream;
    },
  });
}
