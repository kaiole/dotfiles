import { validId, type CodexInfo, type Turn } from "./turn.ts";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};

const tools = new Map([
  ["commandExecution", "Command"], ["fileChange", "File change"], ["mcpToolCall", "MCP"],
  ["webSearch", "Search"], ["collabAgentToolCall", "Agent"],
]);

function outcome(item: Fields) {
  switch (item.status) {
    case "failed": return "failed";
    case "declined": return "declined";
    case "interrupted": return "interrupted";
    case "completed": return item.type === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0
      ? "failed" : "done";
    default: return "ended"; // webSearch, for example, has no success status
  }
}

function progress(plan: unknown) {
  if (!Array.isArray(plan) || plan.length > 256) return;
  if (!plan.length) return "";
  let done = 0, active = 0, step = 0;
  for (const [index, entry] of plan.entries()) {
    switch (fields(entry).status) {
      case "completed": done++; break;
      case "inProgress": active++; step = index + 1; break;
      case "pending": break;
      default: return;
    }
  }
  const now = active === 1 ? `, step ${step} active` : active ? `, ${active} active` : done < plan.length ? ", pending" : "";
  return `Plan ${done}/${plan.length} done${now}`;
}

// Each notification replaces the entire unified diff, not just the last file.
// Don't retain it or produce misleading partial counts for very large changes.
function changes(diff: string) {
  if (!diff) return "";
  if (diff.length > 262_144) return "Large diff";
  let plus = 0, minus = 0, hunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff ")) hunk = false;
    else if (line.startsWith("@@ ")) hunk = true;
    else if (line[0] === "+" && (hunk || !line.startsWith("+++ "))) plus++;
    else if (line[0] === "-" && (hunk || !line.startsWith("--- "))) minus++;
  }
  return `Diff +${plus} -${minus}`;
}

// Called only after the adapter binds the exact thread and turn. No native
// content (including plan text, paths and tool arguments) goes into a status.
export function activity(turn: Turn, info: CodexInfo): (method: string, p: Fields) => void {
  const seen = new Map<string, { name: string; ordinal: number; ended: boolean }>();
  const counts = new Map<string, number>();
  let capped = false;
  let latest = "", tool = "", plan = "", diff = "", previous = "";
  function show(first: string) {
    let label = first;
    const others = capped ? [] : Array.from(counts, ([name, count]) => name === latest ? "" : `${name} ${count}`);
    for (const part of [tool, plan, diff, ...others]) {
      if (part && part !== first && label.length + 3 + part.length <= 100) label += ` | ${part}`;
    }
    if (label !== previous) turn.status(label);
    previous = label;
  }
  return (method, p) => {
    if (turn.signal.aborted) return;
    if (method === "thread/tokenUsage/updated") {
      // A snapshot of the last model call, independent of cumulative usage.
      const usage = fields(p.tokenUsage);
      const last = fields(usage.last).totalTokens, window = usage.modelContextWindow;
      if (typeof last === "number" && Number.isSafeInteger(last) && last >= 0) info.last = last;
      else delete info.last;
      if (typeof window === "number" && Number.isSafeInteger(window) && window > 0) info.window = window;
      else delete info.window;
    } else if (method === "turn/plan/updated") {
      const summary = progress(p.plan);
      if (summary === undefined) return;
      plan = summary;
      show(plan || "Plan cleared");
    } else if (method === "turn/diff/updated" && typeof p.diff === "string") {
      diff = changes(p.diff);
      show(diff || "Diff cleared");
    } else if (method === "item/started" || method === "item/completed") {
      const item = fields(p.item);
      const name = typeof item.type === "string" && tools.get(item.type);
      if (!name || !validId(item.id)) return;
      const ended = method === "item/completed";
      const prior = seen.get(item.id);
      if (prior && (prior.name !== name || prior.ended || !ended)) return;
      const state = ended ? outcome(item) : "running";
      if (!prior && seen.size >= 256) capped = true; // no exact counts beyond the ID budget
      if (capped) {
        tool = `${name} ${state} (256+ calls)`;
      } else {
        // Parallel commands can finish out of order. Keep their original numbers.
        const total = (counts.get(name) ?? 0) + (prior ? 0 : 1);
        const ordinal = prior?.ordinal ?? total;
        counts.set(name, total);
        seen.set(item.id, { name, ordinal, ended });
        latest = name;
        tool = `${name} ${ordinal} ${state}${ordinal === total ? "" : ` (${total} total)`}`;
      }
      show(tool);
    }
  };
}
