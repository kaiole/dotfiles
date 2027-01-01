import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Failure, validId, type Vendor } from "./turn.ts";

type Session = ExtensionContext["sessionManager"];
export interface Scope { vendor: Vendor; cwd: string; session: string; file: string | null }
export interface State { model?: string; resume?: string; fresh?: string }
type Record = Scope & { version: 1; model?: string } & (
  { kind: "reset" | "spent" } | { kind: "ready"; id: string; spent: string }
);

export function scope(sm: Session, vendor: Vendor, cwd: string): Scope {
  return { vendor, cwd, session: sm.getSessionId(), file: sm.getSessionFile() ?? null };
}

const key = (s: Scope) => `harness.${s.vendor}`;

function record(entry: SessionEntry | undefined, s: Scope) {
  if (entry?.type !== "custom" || entry.customType !== key(s)) return;
  const r = entry.data as Record | undefined;
  if (r?.version !== 1 || r.vendor !== s.vendor || r.cwd !== s.cwd || r.session !== s.session || r.file !== s.file ||
      (r.model !== undefined && !validId(r.model))) return;
  if (r.kind === "spent" || r.kind === "reset" || (r.kind === "ready" && validId(r.id) && validId(r.spent))) return r;
}

function answer(entry: SessionEntry | undefined, s: Scope) {
  return entry?.type === "message" && entry.message.role === "assistant" && entry.message.provider === "harness" &&
    entry.message.model === s.vendor && entry.message.stopReason === "stop";
}

// A native session is mutable. Never walk back to an older checkpoint on
// rewind: a newer attempt on *any* branch may already have advanced its ID.
export function state(sm: Session, s: Scope): State {
  const entries = sm.getEntries();
  const native = (e: SessionEntry) => e.type === "custom" && e.customType === key(s);
  const i = entries.findLastIndex(native);
  if (i < 0) return {};
  const latest = entries[i];
  const r = record(latest, s);
  if (!r) return { fresh: "different session, directory or invalid checkpoint" };
  const branch = sm.getBranch();
  const j = branch.findIndex(e => e.id === latest.id);
  if (j < 0 || entries.length - i !== branch.length - j || entries.slice(i).some((e, n) => e.id !== branch[j + n].id)) {
    // Model preference belongs to this branch, unlike the mutable CLI ID.
    return { model: record(branch.findLast(native), s)?.model, fresh: "branch changed" };
  }
  const { model } = r;
  if (r.kind !== "ready") return { model, fresh: r.kind === "reset" ? "reset" : "previous turn not confirmed" };
  const spent = record(branch[j - 2], s);
  if (spent?.kind !== "spent" || spent.model !== model || branch[j - 2].id !== r.spent || !answer(branch[j - 1], s)) {
    return { model, fresh: "incomplete checkpoint" };
  }
  return { model, resume: r.id };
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
export function commit(pi: ExtensionAPI, sm: Session, s: Scope, spent: string, id: string) {
  const [start, reply] = sm.getEntries().slice(-2);
  const r = record(start, s);
  if (!validId(id) || r?.kind !== "spent" || start.id !== spent || reply?.parentId !== spent ||
      sm.getLeafId() !== reply.id || !answer(reply, s)) throw new Failure("Native session not saved; next turn starts fresh.");
  pi.appendEntry<Record>(key(s), { ...s, version: 1, kind: "ready", model: r.model, id, spent });
}
