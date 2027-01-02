import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Capability } from "./catalog.ts";
import type { State } from "./history.ts";
import type { review } from "./review.ts";
import { Failure, validId, type CodexInfo, type CodexOptions, type Speed } from "./turn.ts";

const speeds: Record<Speed, string> = { standard: "Standard", fast: "Fast", ultrafast: "Ultrafast", flex: "Flex" };
const speed = (value?: Speed) => value ? speeds[value] : "Inherit";
const inherited = "Default (inherit)";
const fastHelp = "/fast [on|off|default]";
export const codexHelp = "/harness settings | reset | model <id|default> | effort <value|default> | fast on|off|default · " + fastHelp;

function choices(prefix: string, list: string[]) {
  // Pi consumes Enter while an argument menu is open, even for an exact match.
  if (list.includes(prefix)) return null;
  const matches = list.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value.trim() }));
  return matches.length ? matches : null;
}

export function completions(prefix: string, codex: boolean, catalog: Capability[], shortcut = false) {
  const fast = ["on", "off", "default"];
  if (shortcut) return codex ? choices(prefix, fast) : null;
  if (codex && prefix.startsWith("fast ")) return choices(prefix, fast.map(v => `fast ${v}`));
  if (codex && prefix.startsWith("effort ")) {
    return choices(prefix, ["default", ...effortChoices(catalog)].map(v => `effort ${v}`));
  }
  if (prefix.startsWith("model ")) {
    const models = codex ? catalog.map(item => item.model) : [];
    return choices(prefix, ["default", ...models].map(v => `model ${v}`));
  }
  const common = ["status", "reset", "model "];
  return choices(prefix, codex ? ["settings", "fast", "effort ", ...common] : common);
}

export interface CodexFooter extends Pick<CodexInfo, "last" | "window" | "limits"> {
  identity: string;
}

// Only look up the name of an already selected or observed ID. Pi's own
// default model and thinking level say nothing about the separate agent.
export function codexFooter(state: State, info: CodexInfo | undefined, registry: ExtensionContext["modelRegistry"]): CodexFooter {
  const id = state.model ?? info?.model ?? state.loadedModel;
  const name = id ? registry.find("openai-codex", id)?.name || id : "Default";
  const effort = state.codex?.effort ?? info?.effort;
  const tier = state.codex?.speed ?? info?.serviceTier;
  const prefix = tier === "fast" || tier === "priority" ? "󱐋 " : tier === "ultrafast" ? "󱐋󱐋 " : tier === "flex" ? "Flex " : "";
  return {
    identity: `${prefix}${name} (CDX)${effort ? ` · ${effort}` : ""}`,
    last: info?.last, window: info?.window, limits: info?.limits,
  };
}

// Settings readback is the thread configuration, NOT what the server billed
// for a particular turn. Keep the request and the observation separate.
export function summary(state: State, info?: CodexInfo) {
  const { effort, speed: tier } = state.codex ?? {};
  const history = state.resume ? "resume" : "fresh";
  const request = tier ? `${speed(tier)} requested` : "inherit speed";
  const lines = [`Codex · ${history}${state.fresh ? ` (${state.fresh})` : ""}`,
    `Next: ${state.model ?? inherited} · effort: ${effort ?? "inherit"} · ${request}`];
  if (state.loadedModel && !info) lines.push(`Last thread model: ${state.loadedModel}`);
  if (info) {
    lines.push(`Last thread settings: ${info.model ?? "unknown model"} · effort: ${info.effort ?? "unknown"} · base tier: ${info.serviceTier ?? "unknown"}`);
    if (info.last !== undefined || info.window !== undefined) {
      lines.push(`Last reported call: ${info.last ?? "?"} tokens · model context window: ${info.window ?? "?"}`);
    }
  }
  lines.push("Speed is a request, not a billing report. Inherit uses native settings, which may be premium.");
  return lines.join("\n");
}

interface Draft extends CodexOptions { model?: string }
export interface Controls {
  ui: ExtensionContext["ui"];
  signal: AbortSignal;
  confirm: typeof review;
  cwd: string;
  probe(): Promise<Capability[]>;
  verify(): void;
}

// A selector is only a staging area. Revalidate the command after every
// dialog, including on cancellation, before starting the next operation.
async function pick<T>(control: Controls, title: string, values: T[], label: (item: T) => string) {
  control.verify();
  const options = values.map(label);
  const value = await control.ui.select(title, options, { signal: control.signal });
  control.verify();
  if (value === undefined) return;
  const index = options.indexOf(value);
  if (index < 0) throw new Failure("Invalid Codex selection.");
  return values[index];
}

const modes: (Speed | "default" | "cancel")[] = ["cancel", "default", "standard", "fast", "ultrafast", "flex"];
async function chooseSpeed(control: Controls, current: Draft, available: Speed[]) {
  const chosen = await pick(control, `Speed · ${speed(current.speed)} now · checked on next prompt`,
    modes.filter(v => v === "cancel" || v === "default" || available.includes(v)), v => {
      if (v === "cancel") return "Cancel";
      if (v === "default") return "Default · inherit (may be premium)";
      if (v === "standard") return "Standard · Fast off";
      return `${speeds[v]} · ${v === "flex" ? "may be slower" : "may cost more"}`;
    });
  return chosen === "cancel" ? undefined : chosen;
}

function fresh(current: State, draft: Draft) {
  // An explicit model already bypasses Codex's persisted effort on resume.
  return draft.model !== current.model || (!current.model && !!current.stickyEffort && !draft.effort);
}

export async function readModels(control: Controls, cycling = false) {
  const ok = await control.confirm(control.ui, "Read Codex models?", [
    `Directory: ${JSON.stringify(control.cwd)}`,
    "Starts the Codex CLI with your environment and settings. It may contact your account.",
    "Pi only lists models. It won't send your draft or start a thread. Esc cancels.",
    ...(cycling ? ["Pi will select the next effort. If the model is unknown, choices span models."] : []),
  ].join("\n"), "Read models", control.signal);
  control.verify();
  if (!ok) return;
  const catalog = await control.probe();
  control.verify();
  if (!catalog.length) throw new Failure("Codex advertised no usable models. Check its version and sign-in outside Pi.");
  return catalog;
}

function effortChoices(models: Capability[]) {
  return [...new Set(models.flatMap(m => m.efforts))];
}

// Cycle from the footer's value in native order. Never include "default":
// clearing a sticky effort on the CLI default model can cost a conversation.
export function cycleEffort(current: State, info: CodexInfo | undefined, catalog: Capability[]) {
  const model = current.model ?? info?.model ?? current.loadedModel;
  const efforts = info?.efforts ?? (model ? catalog.find(m => m.model === model)?.efforts : effortChoices(catalog));
  if (!efforts?.length) throw new Failure("No Codex efforts available for this model. Check /harness settings.");
  const active = current.codex?.effort ?? info?.effort;
  const effort = efforts[(efforts.indexOf(active ?? "") + 1) % efforts.length];
  if (effort === active) throw new Failure("Codex offers only one effort for this model.");
  return { model: current.model, options: { ...current.codex, effort }, reset: false };
}

async function settings(current: State, draft: Draft, control: Controls) {
  const catalog = await readModels(control);
  if (!catalog) return false;
  for (;;) {
    // There is no reliable CLI model until the thread opens. Never turn a
    // catalog default into a selection. Show the union, then check the actual
    // model and its enabled features in the separately consented native turn.
    const models = catalog.filter(c => draft.model === undefined || c.model === draft.model);
    const note = draft.model ? "Checked again before sending" : "Default model unknown · options across models";
    const apply = fresh(current, draft) ? "Apply · start fresh" : "Apply";
    const action = await pick(control, `Codex settings · ${note}\nEsc discards all changes`, [
      `Model   ${draft.model ?? inherited}`, `Effort  ${draft.effort ?? inherited}`,
      `Speed   ${speed(draft.speed)}`, apply, "Cancel",
    ], text => text);
    if (!action || action === "Cancel") return false;
    if (action === apply) return true;
    if (action.startsWith("Model")) {
      const chosen = await pick(control, "Model · changing starts fresh and clears effort and speed",
        [inherited, ...catalog.map(c => c.model)], text => text);
      if (!chosen) return false;
      const model = chosen === inherited ? undefined : chosen;
      if (model !== draft.model) {
        draft.model = model;
        delete draft.effort;
        delete draft.speed;
      }
    } else if (action.startsWith("Effort")) {
      const chosen = await pick(control, "Effort · restoring defaults may start fresh",
        [inherited, ...effortChoices(models)], text => text);
      if (!chosen) return false;
      draft.effort = chosen === inherited ? undefined : chosen;
    } else {
      const chosen = await chooseSpeed(control, draft, models.flatMap(m => m.speeds));
      if (!chosen) return false;
      draft.speed = chosen === "default" ? undefined : chosen;
    }
  }
}

export async function change(current: State, args: string, control: Controls) {
  const [action, value, extra] = args.trim().split(/\s+/);
  const draft: Draft = { ...current.codex, model: current.model };
  if (extra) throw new Failure(codexHelp);
  if (action === "settings" && !value) {
    if (!await settings(current, draft, control)) return;
  } else if (action === "model" && validId(value)) {
    draft.model = value === "default" ? undefined : value;
    if (draft.model !== current.model) {
      delete draft.effort;
      delete draft.speed;
    }
  } else if (action === "effort" && validId(value)) {
    draft.effort = value === "default" ? undefined : value;
  } else if (action === "fast") {
    if (value === undefined) {
      const chosen = await chooseSpeed(control, draft, ["standard", "fast"]);
      if (!chosen) return;
      draft.speed = chosen === "default" ? undefined : chosen;
    } else if (value === "on") draft.speed = "fast";
    else if (value === "off") draft.speed = "standard";
    else if (value === "default") delete draft.speed;
    else throw new Failure(fastHelp);
  } else if (action !== "reset" || value) throw new Failure(codexHelp);

  const { model, speed: tier, effort } = draft;
  const reset = action === "reset" || action === "model" || fresh(current, draft);
  if (tier && tier !== "standard" && (tier !== current.codex?.speed || model !== current.model)) {
    control.verify();
    const ok = await control.confirm(control.ui, `Request Codex ${speed(tier)}?`, [
      `Model: ${model ?? "Default (follows the model selected by Codex)"}`,
      "This can change cost or consume quota faster. Check your Codex plan before enabling it.",
      "Requested every turn on this branch, including after reset, until changed. No speed or billing guarantee.",
    ].join("\n"), "Use tier", control.signal);
    control.verify();
    if (!ok) return;
  }
  if (!reset && tier === current.codex?.speed && effort === current.codex?.effort) return;
  return { model, options: { ...(tier && { speed: tier }), ...(effort && { effort }) }, reset };
}
