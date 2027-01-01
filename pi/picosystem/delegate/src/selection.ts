import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Shared by interactive threads and headless workers.
export const modelGuidance = [
  "Prioritize quality. Prefer Astra when a worker's judgment will drive your decision or mistakes are hard to detect.",
  "openai-codex/gpt-6-luna: low for mechanical tasks, high for focused repository exploration, xhigh for exhaustive searches across code or documents.",
  "openai-codex/gpt-6.2-sol: medium for routine implementation and simple, reproducible bugs; high for tracing a specific execution path, gathering evidence and sources, and routine fact-checking.",
  "openai-codex/gpt-6.3-astra: high for routine independent reviews; xhigh for complex debugging and root-cause analysis (especially intermittent failures and concurrency bugs), substantial reviews, complex implementation, architecture, difficult reasoning, consequential research or weighing conflicting evidence. Escalate to max for exceptionally difficult problems that remain unresolved.",
].join(" ");

export const model = Type.String({ description: "Exact provider/model ID" });
export const thinking = Type.String({ enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  description: "Reasoning effort supported by this model" });

export interface Selection { model: string; thinking: string }

// The CLI accepts fuzzy model matches and clamps unsupported levels. Don't
// silently run a different selection than the one shown to the parent.
export function exactModel(ctx: ExtensionContext, model: string) {
  const slash = model?.indexOf("/");
  const found = slash > 0 && ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
  if (!found || found.provider !== model.slice(0, slash) || found.id !== model.slice(slash + 1)) {
    throw new Error(`Expected an exact provider/model, got '${model}'.`);
  }
  if (found.provider === "harness") throw new Error("Native agents require standalone interactive Pi.");
  return found;
}

export function resolveSelection(ctx: ExtensionContext, { model, thinking }: Selection) {
  const found = exactModel(ctx, model);
  const levels = getSupportedThinkingLevels(found);
  const level = levels.find(l => l === thinking);
  if (!level) throw new Error(`Choose a thinking level for ${model}: ${levels.join(", ")}.`);
  return { model: found, thinking: level };
}

export function select(ctx: ExtensionContext, { model, thinking }: Selection): Selection {
  resolveSelection(ctx, { model, thinking });
  return { model, thinking };
}
