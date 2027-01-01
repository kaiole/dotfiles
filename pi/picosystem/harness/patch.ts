import { resolve } from "node:path";
import { validId } from "./turn.ts";

export const PATCH_LIMIT = 32_768;

type Fields = Record<string, unknown>;
function only(value: unknown, keys: string[]): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
}

// Each physical line is a JSON string. In particular, an ending LF produces a
// final "", tabs differ from literal \\t, and spaces remain inside the quotes.
// Escape non-ASCII too: no terminal controls, bidi reordering or zero-width text.
function quote(line: string) {
  return JSON.stringify(line).replace(/[^ -~]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function patch(item: Fields, cwd: string): { title: string; details: string } | undefined {
  if (item.type !== "fileChange" || item.status !== "inProgress" || !validId(item.id) || item.completedAtMs != null ||
      (item.startedAtMs != null && !Number.isSafeInteger(item.startedAtMs)) ||
      !only(item, ["type", "id", "status", "changes", "startedAtMs", "completedAtMs"]) ||
      !Array.isArray(item.changes) || !item.changes.length || !/^\/[ -~]{0,179}$/.test(cwd)) return;

  const paths = new Set<string>();
  let details = `Directory: ${JSON.stringify(cwd)}\nDiffs: one JSON string per line; LF between strings.`;
  for (const change of item.changes) {
    if (!only(change, ["path", "kind", "diff"])) return;
    const { path, kind, diff } = change;
    if (!only(kind, ["type", "move_path"]) || kind.move_path != null) return;
    if (kind.type !== "add" && kind.type !== "delete" && kind.type !== "update") return;
    if (kind.type !== "update" && "move_path" in kind) return;
    if (typeof path !== "string" || !/^[ -~]{1,180}$/.test(path) || !path.trim() ||
        path.replace(/^\//, "").split("/").some(part => !part || part === "." || part === "..")) return;
    const target = resolve(cwd, path);
    if (paths.has(target)) return;
    paths.add(target);
    if (typeof diff !== "string" || !diff || details.length + diff.length > PATCH_LIMIT || /[\ud800-\udfff]/u.test(diff)) return;
    details += `\n${kind.type} ${JSON.stringify(path)}\nDiff:\n${diff.split("\n").map(quote).join("\n")}`;
    if (details.length > PATCH_LIMIT) return;
  }
  return { title: "Allow Codex to apply this file change once?", details };
}
