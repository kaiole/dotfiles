import { createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError, type AssistantMessage, type TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease } from "@earendil-works/pi-tui";
import { admission, api, labels } from "./admission.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { PATCH_LIMIT } from "./patch.ts";
import { review } from "./review.ts";
import { Failure, validId, type Adapter, type Vendor } from "./turn.ts";

const adapters: Record<Vendor, Adapter> = { codex, claude, antigravity };
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

export default function harness(pi: ExtensionAPI) {
  const take = admission(pi, data => !isKeyRelease(data) &&
    (getKeybindings().matches(data, "tui.input.submit") || getKeybindings().matches(data, "app.message.followUp")), review,
    data => !isKeyRelease(data) && getKeybindings().matches(data, "tui.select.cancel"));
  pi.registerProvider("harness", {
    name: "Native agents",
    baseUrl: "local://harness",
    apiKey: "local", // Static availability marker. No login, credentials or HTTP.
    api,
    models: Object.entries(labels).map(([id, name]) => ({
      id, name, ...(id !== "codex" && { label: `${name} CLI` }), rank: 1, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Pi requires metadata. These aren't limits on the native agent's own context.
      contextWindow: 1_000_000, maxTokens: 64_000,
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", api, provider: model.provider, model: model.id, timestamp: Date.now(), content: [], stopReason: "pending",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      let block: TextContent | undefined;
      function finishText() {
        if (block) stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
        block = undefined;
      }
      function fail(error: unknown, aborted = false) {
        finishText();
        message.stopReason = aborted ? "aborted" : "error";
        message.errorMessage = aborted ? "Native turn cancelled." : error instanceof Failure ? error.message : "Native turn failed. Check the CLI and its sign-in.";
        if (isRetryableAssistantError(message) || isContextOverflow(message, model.contextWindow)) {
          message.errorMessage = "Native turn failed. Check the CLI and its sign-in.";
        }
        stream.push({ type: "error", reason: message.stopReason, error: message });
        stream.end();
      }
      const claim = take(model, context, options);
      if (!claim) {
        fail(new Failure("Native agents require an unmodified, new prompt in standalone interactive Pi."), options?.signal?.aborted);
        return stream;
      }
      const { signal, vendor, cwd, text } = claim;
      const ui = claim.ctx.ui;
      const dialogs = new AbortController();
      const dialogSignal = AbortSignal.any([signal, dialogs.signal]);
      let asking = false;
      const status = (label: string) => {
        const text = label.replace(unsafe, "").replace(/\s+/g, " ");
        if (vendor === "codex") claim.progress(text.slice(0, 100)); // /harness status only
        else ui.setStatus("harness", `${labels[vendor]} · ${text.slice(0, 72)}`);
      };
      claim.track((async () => {
        try {
          // Expose only a transport descriptor to Pi instrumentation. There
          // are no HTTP responses or raw provider events on this interface.
          const descriptor = Object.freeze({ type: "native-turn", vendor });
          const proposed = await options?.onPayload?.(descriptor, model);
          if (proposed !== undefined && proposed !== descriptor) throw new Failure("Native turns cannot be transformed.");
          const { model: nativeModel, resume, spent, codex, loadedModel } = claim.begin();
          stream.push({ type: "start", partial: message });
          status("starting");
          const result = await adapters[vendor]({
            cwd, text, model: nativeModel, resume, signal, status, codex, loadedModel, onCodexInfo: claim.onCodexInfo,
            onDisconnect: () => dialogs.abort(),
            async confirm(title, details) {
              if (asking || dialogSignal.aborted || !details || details.length > (vendor === "codex" ? PATCH_LIMIT : 2000) || title.length > 100 ||
                  `${title}${details}`.match(unsafe)) return false;
              asking = true;
              try {
                return await review(ui, title, details, "Allow once", dialogSignal) && !dialogSignal.aborted;
              } finally { asking = false; }
            },
            delta(chunk) {
              signal.throwIfAborted();
              const delta = chunk.replace(unsafe, "");
              if (!delta) return;
              if (!block) {
                block = { type: "text", text: "" };
                message.content.push(block);
                stream.push({ type: "text_start", contentIndex: 0, partial: message });
              }
              if (block.text.length + delta.length > 2_000_000) throw new Failure("Native response too large.");
              block.text += delta;
              stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
            },
          });
          signal.throwIfAborted();
          if (!validId(result.id) || (resume && result.id !== resume)) throw new Failure("Unexpected native session ID.");
          if (!block?.text.trim()) throw new Failure("No text returned by the native agent.");
          let usage: AssistantMessage["usage"] | undefined;
          if (result.usage) {
            const { input, output, cacheRead = 0, cacheWrite = 0 } = result.usage;
            const totalTokens = input + output + cacheRead + cacheWrite;
            if ([input, output, cacheRead, cacheWrite, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
              usage = { input, output, cacheRead, cacheWrite, totalTokens, cost: { ...message.usage.cost } };
            }
          }
          finishText();
          claim.complete(spent, result.id, usage, result.codex);
          message.stopReason = "stop";
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        } catch (error) { fail(error, signal.aborted); }
        finally {
          dialogs.abort();
          if (vendor !== "codex") {
            try { ui.setStatus("harness", undefined); } catch { /* UI already torn down */ }
          }
        }
      })());
      return stream;
    },
  });
}
