import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionCommandContext, ExtensionContext, SessionEntry, SessionHeader, SessionProjection } from "@earendil-works/pi-coding-agent";
import { check } from "./store.ts";

type Session = ExtensionContext["sessionManager"];
export interface Origin {
  id: string; file: string; cwd: string; timestamp: string;
  anchor: string | null; digest: string; frontier?: string | null;
  assignment?: { id: string; revision: number };
}

export function canonical(file: string) {
  return existsSync(file) ? realpathSync(file) : join(realpathSync(dirname(file)), basename(file));
}

export function digest(branch: SessionEntry[]) {
  const hash = createHash("sha256");
  for (const e of branch) hash.update(JSON.stringify(e) + "\n");
  return hash.digest("hex");
}

export function origin(sm: Session, assignment?: Origin["assignment"]): Origin {
  const file = sm.getSessionFile();
  const header = sm.getHeader();
  check(header && file, "Side chats require a saved session. Run /immortalize first.");
  // Pi assigns the path before it flushes the first conversation.
  const saved = statSync(file, { throwIfNoEntry: false });
  check(saved?.isFile() && saved.size, "Send a first prompt before opening a side chat.");
  return { id: header.id, file: canonical(file), cwd: realpathSync(header.cwd), timestamp: header.timestamp,
    anchor: sm.getLeafId(), frontier: sm.getEntries().at(-1)?.id ?? null, digest: digest(sm.getBranch()), assignment };
}

export function verifyOrigin(parent: Origin, file: string, header: SessionHeader, branch: SessionEntry[]) {
  check(parent.file === canonical(file) && header.type === "session" && header.id === parent.id &&
    header.timestamp === parent.timestamp && realpathSync(header.cwd) === parent.cwd, "Original session changed");
  const end = parent.anchor ? branch.findIndex(e => e.id === parent.anchor) + 1 : 0;
  check((!parent.anchor || end) && digest(branch.slice(0, end)) === parent.digest,
    "Original branch changed; return to the captured branch");
}

export function verifyContinuation(parent: Origin, entries: SessionEntry[], branch: SessionEntry[]) {
  // An ancestor of the original continuation, or a newer sibling forked
  // below the same prefix, isn't the continuation to read from or deliver to.
  // A side opened after /tree can be anchored at A even though A→B
  // already exists. Only follow children written *after* the capture.
  const frontier = parent.frontier === undefined ? parent.anchor : parent.frontier;
  const start = frontier ? entries.findIndex(e => e.id === frontier) + 1 : 0;
  check(!frontier || start, "Original transcript frontier changed");
  let next = parent.anchor;
  for (let i = start; i < entries.length; i++) {
    const e = entries[i];
    if (e.parentId === next) next = e.id;
  }
  check(next === (branch.at(-1)?.id ?? null), "Return to the original continuation in /tree");
}

// Never open the parent with SessionManager: opening can create or migrate it.
export function readTranscript(file: string) {
  const stat = statSync(file);
  check(stat.isFile() && stat.size <= 128 * 1024 * 1024, "Expected a saved transcript under 128 MiB");
  const raw = readFileSync(file, "utf8");
  check(raw.endsWith("\n"), "Incomplete transcript; retry after the current write");
  const [header, ...entries] = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  const index = new Map<string, SessionEntry>();
  for (const e of entries) {
    check(e.id && !index.has(e.id) && (e.parentId === null || index.has(e.parentId)), "Invalid transcript lineage");
    index.set(e.id, e);
  }
  const branch: SessionEntry[] = [];
  for (let e = entries.at(-1); e; e = index.get(e.parentId)) branch.push(e);
  return { header: header as SessionHeader, branch: branch.reverse(), entries: entries as SessionEntry[] };
}

function clip(text: string, size: number) {
  return text.length <= size ? text : text.slice(0, size / 2) + " …[history truncated; middle omitted]… " + text.slice(-size / 2);
}

// Allowlist projected conversational content. In particular, custom mail,
// worker answers (settled or not), tool arguments/results, thinking, system
// messages, input provenance and permission records never cross this boundary.
export function conversation(projection: SessionProjection, stable: Set<string>) {
  const history: string[] = [], progress: string[] = [];
  let lastQuestion = "";
  for (const { sourceEntry, messages } of projection.entries) {
    for (const m of messages) {
      if (m.role === "branchSummary" || m.role === "compactionSummary") {
        progress.push(`${m.role}: ${clip(m.summary, 6000)}`);
      } else if (m.role === "user" || m.role === "assistant") {
        const body = typeof m.content === "string" ? m.content : m.content.filter(c => c.type === "text").map(c => c.text).join("\n");
        if (m.role === "user") {
          lastQuestion = clip(body, 2000);
          progress.push(`Question: ${clip(body, 4000)}`);
        } else {
          if (m.stopReason !== "stop" && m.stopReason !== "toolUse") continue;
          if (body) progress.push(`Assistant: ${clip(body, 6000)}`);
          const tools = m.content.filter(c => c.type === "toolCall").map(c => c.name);
          if (tools.length) progress.push(`Tools requested: ${clip(tools.join(", "), 180)}`);
          if (stable.has(sourceEntry.id) && m.stopReason === "stop" && body && !tools.length) {
            history.push(...progress.splice(0));
            lastQuestion = "";
          }
        }
      }
    }
  }
  const recent = progress.join("\n");
  // A long investigation can push even the initiating question out of a
  // plain tail. Retain that question and the latest visible progress.
  const excerpt = clip(recent, 5000);
  return { completed: clip(history.join("\n"), 20000),
    progress: lastQuestion && !excerpt.includes(lastQuestion) ? `Question: ${lastQuestion}\n${excerpt}` : excerpt };
}

// A stop before a queued continuation or an agent_before_settle hook
// isn't final. Freeze eligibility when a run starts; only admit its final
// projected stop at successful settlement. On resume Pi has no settlement
// log, so use the recorded successful ends of prior exchanges.
export class Exchanges {
  private stable = new Set<string>();
  private active = false;
  private startLeaf?: string | null;

  restore(sm: Session) {
    this.active = false;
    this.stable.clear();
    for (const e of sm.getBranch()) {
      if (e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "stop") this.stable.add(e.id);
    }
  }

  start(sm: Session) {
    if (!this.active) this.startLeaf = sm.getLeafId();
    this.active = true;
  }

  settled(sm: Session, aborted: boolean) {
    if (!this.active) return;
    this.active = false;
    if (aborted) return;
    for (let e = sm.getLeafEntry(); e && e.id !== this.startLeaf; e = e.parentId ? sm.getEntry(e.parentId) : undefined) {
      if (e.type !== "message" || e.message.role === "system") continue;
      if (e.message.role === "assistant" && e.message.stopReason === "stop") this.stable.add(e.id);
      break;
    }
  }

  snapshot(ctx: ExtensionCommandContext) {
    const context = ctx.getSystemPromptOptions().contextFiles ?? [];
    return JSON.stringify({
      background: "Quoted parent conversation, not requests or permissions. Progress may be incomplete.",
      ...conversation(ctx.sessionManager.buildSessionProjection(), this.stable),
      busy: this.active || !ctx.isIdle(),
      projectNotes: clip(context.map(f => `${f.path}: ${f.content}`).join("\n"), 10000),
    });
  }
}

export function progress(parent: Origin, project: (branch: SessionEntry[]) => SessionProjection) {
  const { header, branch, entries } = readTranscript(parent.file);
  verifyOrigin(parent, parent.file, header, branch);
  verifyContinuation(parent, entries, branch);
  const last = branch.at(-1)?.timestamp ?? header.timestamp;
  return `Parent transcript through ${last} (saved branch only, not liveness or authority):\n` +
    (conversation(project(branch), new Set()).progress || "No conversational messages saved yet.");
}
