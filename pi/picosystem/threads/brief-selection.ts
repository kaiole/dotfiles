import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Selection } from "../delegate/src/selection.ts";
import { MAIL, rejectedBriefs } from "./mail.ts";
import { check, type Assignment, type Store } from "./store.ts";

// The first slash separates the provider. A slash inside a provider name
// cannot round-trip through the tool's provider/model field.
function reference(provider: string, id: string) {
  return provider.includes("/") ? undefined : `${provider}/${id}`;
}

// Pi applies CLI overrides without emitting model_select or saving the
// change. Accept an exact override of each field independently, not a
// fuzzy substitute or a clamped level.
export function restoreFields(ctx: ExtensionContext, args: string[]) {
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  const value = (flag: string) => {
    const index = flags.lastIndexOf(flag);
    return index < 0 ? undefined : flags[index + 1];
  };
  const provider = value("--provider");
  const model = value("--model");
  const active = ctx.model;
  const exact = (s?: string) => !!active && (!provider || provider === active.provider) &&
    (s === active.id || s === reference(active.provider, active.id));
  const suffix = model?.match(/^(.*):(off|minimal|low|medium|high|xhigh|max)$/);
  const inline = suffix && !exact(model) && exact(suffix[1]);
  const level = value("--thinking") ?? (inline ? suffix[2] : undefined);
  return { model: !(exact(model) || inline), thinking: level !== ctx.thinkingLevel };
}

export type Restore = ReturnType<typeof restoreFields>;

// Pi uses the latest physical response unless the last model choice was
// virtual. If that choice disappeared we cannot distinguish a removed
// router from a physical model; don't authorize its last target by default.
export function restoredModel(ctx: ExtensionContext, branch: SessionEntry[], checkpoint?: string) {
  const change = branch.findLast(e => e.type === "model_change");
  const selected = change ? reference(change.provider, change.modelId) : checkpoint;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e === change) break;
    if (e.type !== "message" || e.message.role !== "assistant" || e.message.api === "pi-virtual" ||
        e.message.stopReason === "aborted" || e.message.stopReason === "error") continue;
    const answer = reference(e.message.provider, e.message.model);
    if (selected && selected !== answer) {
      const slash = selected.indexOf("/");
      const model = ctx.modelRegistry.find(selected.slice(0, slash), selected.slice(slash + 1));
      if (!model || model.api === "pi-virtual") return selected;
    }
    return answer;
  }
  return selected;
}

// Snapshot before queueing: Pi may compact before before_agent_start,
// persist a switch before admission, then record an aborted response.
export class BriefSelection {
  readonly previous: Partial<Selection>;
  readonly requested: Partial<Selection>;
  private undo?: () => Promise<void>;

  constructor(ctx: ExtensionContext, db: Store, job: Assignment, restoring?: Restore) {
    this.previous = inherited(ctx, db, job.thread, restoring);
    this.requested = job.admitted ? this.previous :
      { model: job.model ?? this.previous.model, thinking: job.thinking ?? this.previous.thinking };
  }

  async apply(ctx: ExtensionContext, use: (selection: Selection) => Promise<void>) {
    const { model, thinking } = this.requested;
    check(model && thinking, "No model or thinking level to reuse");
    const { model: oldModel, thinking: oldThinking } = this.previous;
    if (oldModel && oldThinking && (model !== oldModel || thinking !== oldThinking)) {
      this.undo = async () => {
        // Don't overwrite an intervening user switch.
        if (this.matches(ctx)) await use({ model: oldModel, thinking: oldThinking });
      };
    }
    await use({ model, thinking });
  }

  matches(ctx: ExtensionContext) {
    return !!ctx.model && !!this.requested.model && !!this.requested.thinking &&
      this.requested.model === reference(ctx.model.provider, ctx.model.id) && this.requested.thinking === ctx.thinkingLevel;
  }

  restoreProblem(ctx: ExtensionContext) {
    if (this.matches(ctx)) return;
    const { model, thinking } = this.requested;
    return `Cannot restore ${model} ${thinking}; check /model and /thinking before resuming`;
  }

  rollback() { return this.undo?.(); }
}

function inherited(ctx: ExtensionContext, db: Store, thread: string, restoring?: Restore): Partial<Selection> {
  const { model: active, thinkingLevel, sessionManager } = ctx;
  const branch = sessionManager.getBranch();
  const live = active && reference(active.provider, active.id);
  let changedLevel = false;
  // Rejecting a first delivery must not let Pi's aborted response (possibly
  // on a fallback model) become the default for the next attempt.
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "thinking_level_change") changedLevel = true;
    if (e.type === "model_change" ||
        (e.type === "message" && e.message.role === "assistant" &&
         e.message.stopReason !== "aborted" && e.message.stopReason !== "error")) break;
    if (e.type !== "custom_message" || e.customType !== MAIL) continue;
    const details = e.details as { previous?: Partial<Selection>; ids?: string[] } | undefined;
    if (details?.previous && Array.isArray(details.ids)) {
      const rejected = rejectedBriefs(db, thread);
      if (details.ids.some(id => rejected.has(id))) return {
        model: restoring?.model === false ? live : details.previous.model,
        thinking: changedLevel || restoring?.thinking === false ? thinkingLevel : details.previous.thinking,
      };
    }
    break;
  }
  // On automatic reopen Pi can silently fall back or clamp effort. Live
  // reuse must instead keep the user's current /model and /thinking.
  if (!restoring) return { model: live, thinking: thinkingLevel };
  // Pi may skip writing an explicit choice equal to the startup fallback
  // or clamp. An admitted envelope is a checkpoint even if Pi crashed
  // before the first response; later native switches still take precedence.
  let checkpoint: Selection | undefined;
  let rejected: Set<string> | undefined;
  let tail = branch;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type !== "custom_message" || e.customType !== MAIL) continue;
    const details = e.details as { selection?: Selection; ids?: string[] } | undefined;
    if (!details?.selection || !Array.isArray(details.ids)) continue;
    const retired = rejected ??= rejectedBriefs(db, thread);
    if (details.ids.some(id => retired.has(id))) continue;
    checkpoint = details.selection;
    tail = branch.slice(i + 1);
    break;
  }
  const recorded = checkpoint || tail.some(e => e.type === "model_change" ||
    (e.type === "message" && e.message.role === "assistant" && e.message.api !== "pi-virtual"));
  return {
    model: restoring.model && recorded ? restoredModel(ctx, tail, checkpoint?.model) : live,
    thinking: restoring.thinking
      ? tail.findLast(e => e.type === "thinking_level_change")?.thinkingLevel ?? checkpoint?.thinking ?? thinkingLevel
      : thinkingLevel,
  };
}
