import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Failure, validId, type CodexOptions, type Vendor } from "./turn.ts";

type Session = ExtensionContext["sessionManager"];
export interface Scope { vendor: Vendor; cwd: string; session: string; file: string | null }
interface CodexCheckpoint { loadedModel?: string; stickyEffort?: true }
export interface State extends CodexCheckpoint { model?: string; resume?: string; fresh?: string; codex?: CodexOptions }
type Saved = Scope & { version: 1 };
type Preferences = Saved & { model: string | null; after: string | null; index: number; options: CodexOptions };
type Record = Saved & { model?: string } & (
  { kind: "reset" | "spent" } | ({ kind: "ready"; id: string; spent: string } & CodexCheckpoint)
);

export function scope(sm: Session, vendor: Vendor, cwd: string): Scope {
  return { vendor, cwd, session: sm.getSessionId(), file: sm.getSessionFile() ?? null };
}

const key = (s: Scope) => `harness.${s.vendor}`;
const preferencesKey = "harness.codex.options";
const isPreferences = (e: SessionEntry) => e.type === "custom" && e.customType === preferencesKey;

function sameSession(sm: Session, s: Scope) {
  return sm.getSessionId() === s.session && (sm.getSessionFile() ?? null) === s.file;
}

function matches(r: Saved | undefined, s: Scope): r is Saved {
  return r?.version === 1 && r.vendor === s.vendor && r.cwd === s.cwd && r.session === s.session && r.file === s.file;
}

function record(entry: SessionEntry | undefined, s: Scope) {
  if (entry?.type !== "custom" || entry.customType !== key(s)) return;
  const r = entry.data as Record | undefined;
  if (!matches(r, s) || (r.model !== undefined && !validId(r.model))) return;
  if (r.kind === "spent" || r.kind === "reset" || (r.kind === "ready" && validId(r.id) && validId(r.spent) &&
      (s.vendor !== "codex" || ((r.stickyEffort === undefined || r.stickyEffort === true) &&
        (r.loadedModel === undefined || validId(r.loadedModel) && (!r.model || r.loadedModel === r.model)))))) return r;
}

function answer(entry: SessionEntry | undefined, s: Scope) {
  return entry?.type === "message" && entry.message.role === "assistant" && entry.message.provider === "harness" &&
    entry.message.model === s.vendor && entry.message.stopReason === "stop";
}

function paired(entries: SessionEntry[], i: number, s: Scope, ready: Extract<Record, { kind: "ready" }>) {
  const spent = record(entries[i - 2], s);
  return spent?.kind === "spent" && spent.model === ready.model && entries[i - 2].id === ready.spent && answer(entries[i - 1], s);
}

function linear(entries: SessionEntry[], branch: SessionEntry[], i: number) {
  const j = branch.findIndex(e => e.id === entries[i].id);
  if (j < 0 || entries.length - i !== branch.length - j || entries.slice(i).some((e, n) => e.id !== branch[j + n].id)) return -1;
  return j;
}

function validate(options: CodexOptions | undefined) {
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(k => k !== "speed" && k !== "effort")) return;
  const { speed, effort } = options;
  if (speed !== undefined && !["fast", "standard", "ultrafast", "flex"].includes(speed)) return;
  if (effort !== undefined && (!validId(effort) || effort === "default")) return;
  return Object.freeze({ ...(speed && { speed }), ...(effort && { effort }) });
}

// Bind both positions: a sibling can share a parent, but not a position in
// Pi's append-only log. Copying a previously paid choice must not reapply it.
function preferences(entry: SessionEntry | undefined, index: number, s: Scope, model?: string) {
  if (entry?.type !== "custom" || entry.customType !== preferencesKey) return;
  const p = entry.data as Preferences | undefined;
  if (!matches(p, s) || p.model !== (model ?? null) || p.index !== index ||
      p.after !== entry.parentId || (p.after !== null && !validId(p.after)) ||
      Object.keys(p).some(k => !["vendor", "session", "file", "cwd", "version", "model", "after", "index", "options"].includes(k))) return;
  return validate(p.options);
}

// A native session is mutable. Never walk back to an older checkpoint on
// rewind: a newer attempt on *any* branch may already have advanced its ID.
function checkpoint(entries: SessionEntry[], branch: SessionEntry[], s: Scope): State {
  const native = (e: SessionEntry) => e.type === "custom" && e.customType === key(s);
  const i = entries.findLastIndex(native);
  if (i < 0) return {};
  const r = record(entries[i], s);
  if (!r) return { fresh: "different session, directory or invalid checkpoint" };
  const j = linear(entries, branch, i);
  if (j < 0) {
    // Model preference belongs to this branch, unlike the mutable CLI ID.
    return { model: record(branch.findLast(native), s)?.model, fresh: "branch changed" };
  }
  const { model } = r;
  if (r.kind !== "ready") return { model, fresh: r.kind === "reset" ? "reset" : "previous turn not confirmed" };
  if (!paired(branch, j, s, r) || (s.vendor === "codex" && !paired(entries, i, s, r))) {
    return { model, fresh: "incomplete checkpoint" };
  }
  // A later well-formed preference must not mask a broken change since this ID.
  if (s.vendor === "codex") {
    for (let n = i + 1; n < entries.length; n++) {
      if (isPreferences(entries[n]) && !preferences(entries[n], n, s, model)) return { model, fresh: "invalid Codex settings" };
    }
  }
  // This bit describes the resumed thread, not a preference. Merely setting
  // an effort and then clearing it before dispatch shouldn't lose a history.
  return { model, resume: r.id,
    ...(s.vendor === "codex" && r.loadedModel && { loadedModel: r.loadedModel }),
    ...(s.vendor === "codex" && r.stickyEffort && { stickyEffort: true }) };
}

export function state(sm: Session, s: Scope): State {
  if (s.vendor === "codex" && !sameSession(sm, s)) return { fresh: "different session" };
  const entries = sm.getEntries();
  const branch = sm.getBranch();
  const current = checkpoint(entries, branch, s);
  if (s.vendor !== "codex") return current;
  // Choices can cost money. Use only the global latest choice on an unbroken
  // path, never an ancestor's old Fast selection after rewind or divergence.
  const i = entries.findLastIndex(isPreferences);
  if (i < 0) return current;
  const j = linear(entries, branch, i);
  if (j < 0 || entries[i].parentId !== (branch[j - 1]?.id ?? null)) return current;
  const options = preferences(entries[i], i, s, current.model);
  if (!options || (!options.speed && !options.effort)) return current;
  for (let n = i + 1; n < entries.length; n++) {
    const e = entries[n];
    if (e.type !== "custom" || e.customType !== key(s)) continue;
    const r = record(e, s);
    if (!r || r.kind === "reset" || r.model !== current.model || (r.kind === "ready" && !paired(entries, n, s, r))) return current;
  }
  return { ...current, codex: options };
}

export function configure(pi: ExtensionAPI, sm: Session, s: Scope, model: string | undefined, options: CodexOptions, reset: boolean): void {
  const checked = validate(options);
  if (s.vendor !== "codex" || !sameSession(sm, s) || !checked || (model !== undefined && !validId(model)) ||
      (!reset && state(sm, s).model !== model)) throw new Failure("Invalid Codex settings.");
  // Reset is a barrier. If the second append fails, neither the old ID nor
  // the old paid choices can transfer to a new history (even the same model).
  if (reset) mark(pi, sm, s, "reset", model);
  const after = sm.getLeafId(), index = sm.getEntries().length;
  pi.appendEntry<Preferences>(preferencesKey, { ...s, version: 1, model: model ?? null, after, index, options: checked });
  const entry = sm.getLeafEntry();
  if (entry?.parentId !== after || !preferences(entry, index, s, model)) throw new Failure("Could not save Codex settings.");
}

// Pi appends synchronously, rolling back on write failure. Spend even a fresh
// attempt before starting a process; a crash must not revive the prior ID.
export function mark(pi: ExtensionAPI, sm: Session, s: Scope, kind: "spent" | "reset", model?: string) {
  pi.appendEntry<Record>(key(s), { ...s, version: 1, kind, model });
  const entry = sm.getLeafEntry();
  if (!entry || record(entry, s)?.kind !== kind) throw new Failure("Could not mark the native session.");
  return entry.id;
}

// Called at settlement, after the successful assistant is in the transcript.
export function commit(pi: ExtensionAPI, sm: Session, s: Scope, spent: string, id: string, codex?: CodexCheckpoint) {
  const [start, reply] = sm.getEntries().slice(-2);
  const r = record(start, s);
  if (!validId(id) || r?.kind !== "spent" || start.id !== spent || reply?.parentId !== spent ||
      sm.getLeafId() !== reply.id || !answer(reply, s)) throw new Failure("Native session not saved; next turn starts fresh.");
  pi.appendEntry<Record>(key(s), { ...s, version: 1, kind: "ready", model: r.model, id, spent,
    ...(s.vendor === "codex" && validId(codex?.loadedModel) && { loadedModel: codex.loadedModel }),
    ...(s.vendor === "codex" && !r.model && codex?.stickyEffort && { stickyEffort: true }) });
}
