import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rmdir, unlink, utimes } from "node:fs/promises";
import { join, relative } from "node:path";
import type { WorkerHistory, WorkerLink } from "../../workers.ts";
import { NAME } from "./agents.ts";
import type { Meta } from "./run.ts";

const day = 86_400_000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const marker = /^\.(open|prune)-([1-9]\d*)-(.+)$/;

function markerStatus(name: string) {
  const match = marker.exec(name);
  if (!match || !uuid.test(match[3])) return;
  try { process.kill(Number(match[2]), 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return "stale"; }
  return match[1];
}

// Publish before checking for the other side. An opener and a sweep can't
// both pass, even in separate Pi processes. No heartbeat or long-held lock.
function claim(dir: string, kind: "open" | "prune") {
  const name = `.${kind}-${process.pid}-${randomUUID()}`;
  const file = join(dir, name);
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const release = () => { try { unlinkSync(file); } catch { /* removed or no longer writable */ } };
  try {
    const busy = readdirSync(dir).some(n => {
      if (n === name) return false;
      const other = markerStatus(n);
      return other === "prune" || (kind === "prune" && other === "open");
    });
    if (!busy) return release;
  } catch (error) { release(); throw error; }
  release();
}

/** Opening and closing refresh the group mtime, including for custom session paths. */
export class WorkerFiles {
  private held = new Map<string, () => void>();

  open(root: string, create = false) {
    if (this.held.has(root)) return;
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    const release = claim(root, "open");
    if (!release) throw new Error("Subagent cleanup in progress. Retry shortly.");
    this.held.set(root, release);
  }

  resume(base: string, id: string, file?: string) {
    if (uuid.test(id)) this.open(join(base, id));
    // /subagents also offers a command to open a worker's own transcript.
    const owner = file && relative(base, file).split("/")[0];
    if (owner && uuid.test(owner)) this.open(join(base, owner));
  }

  close() {
    for (const release of this.held.values()) release();
    this.held.clear();
  }
}

// Validate the entire group, not just meta.json. An unrecognized file (even
// an intentional .keep), a link, or an unverified sibling preserves it all.
const artifacts = new Set(["meta.json", "prompt.md", "result.md", "stderr.log"]);
function taskFile(name: string) {
  const suffix = "-result.md";
  return artifacts.has(name) || (name.endsWith(suffix) && uuid.test(name.slice(0, -suffix.length)));
}

async function expired(dir: string, before: number) {
  const workers: WorkerHistory[] = [];
  const remove: string[] = [];
  const empty: string[] = [];
  for (const task of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, task.name);
    if (task.isFile() && markerStatus(task.name) === "stale") {
      remove.push(path);
      continue;
    }
    if (!task.isDirectory() || !NAME.test(task.name) || (await lstat(path)).mtimeMs >= before) return;
    const files = await readdir(path, { withFileTypes: true });
    if (!["meta.json", "prompt.md", "session"].every(n => files.some(f => f.name === n))) return;
    for (const f of files) {
      if (f.name === "session") {
        if (!f.isDirectory()) return;
      } else {
        if (!f.isFile() || !taskFile(f.name)) return;
        remove.push(join(path, f.name));
      }
      if ((await lstat(join(path, f.name))).mtimeMs >= before) return;
    }
    const meta: Meta = JSON.parse(await readFile(join(path, "meta.json"), "utf8"));
    const { sessionId, owner, status } = meta;
    if (meta.name !== task.name || typeof sessionId !== "string" || !uuid.test(sessionId) || typeof meta.loadout?.agent !== "string") return;
    if (owner !== undefined && (typeof owner?.assignment !== "string" || !Number.isSafeInteger(owner.revision))) return;
    const unverified = status === "queued" || status === "running";
    if (unverified ? !owner : !["done", "failed", "cancelled"].includes(status)) return;
    workers.push({ sessionId, owner, unverified });
    const session = join(path, "session");
    for (const f of await readdir(session, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(`_${meta.sessionId}.jsonl`) || (await lstat(join(session, f.name))).mtimeMs >= before) return;
      remove.push(join(session, f.name));
    }
    empty.push(session, path);
  }
  return { workers, remove, empty };
}

// Old groups predate the open markers. Check standard Pi session filenames
// without loading conversation bodies. No match is NOT a reason to prune early.
async function protectRecent(agent: string, ids: Set<string>, before: number) {
  const sessions = join(agent, "sessions");
  if (!lstatSync(sessions, { throwIfNoEntry: false })) return;
  for (const project of await readdir(sessions, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(sessions, project.name);
    for (const file of await readdir(dir)) {
      const id = file.split("_")[1]?.slice(0, 36);
      if (id && ids.has(id) && file.endsWith(".jsonl") && (await lstat(join(dir, file))).mtimeMs >= before) ids.delete(id);
    }
  }
}

/** Only global settings can opt this profile into deleting worker files. */
export async function pruneWorkers(agent: string, current: string, canPrune?: WorkerLink["canPrune"], now = Date.now()) {
  const base = join(agent, "subagents");
  if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return 0;
  const stamp = join(base, ".last-prune");
  const last = lstatSync(stamp, { throwIfNoEntry: false });
  if (last && (!last.isDirectory() || last.mtimeMs > now - day)) return 0;
  const days = JSON.parse(await readFile(join(agent, "settings.json"), "utf8"))?.subagents?.retentionDays;
  if (!Number.isSafeInteger(days) || days < 1) return 0;
  const before = now - days * day;
  const ids = new Set<string>();
  for (const d of await readdir(base, { withFileTypes: true })) {
    if (d.isDirectory() && d.name !== current && uuid.test(d.name) && (await lstat(join(base, d.name))).mtimeMs < before) ids.add(d.name);
  }
  if (ids.size) await protectRecent(agent, ids, before);
  let count = 0;
  for (const id of ids) {
    const dir = join(base, id);
    try {
      const plan = await expired(dir, before);
      if (!plan) continue;
      if (canPrune) {
        if (!canPrune(id, plan.workers)) continue;
      } else if (plan.workers.some(w => w.owner) || lstatSync(join(agent, "threads.db"), { throwIfNoEntry: false })) continue;
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.mtimeMs >= before) continue;
      const release = claim(dir, "prune");
      if (!release) continue;
      try {
        // No recursive rm: leave unexpected arrivals alone and keep our
        // marker visible until the last worker file is gone.
        for (const file of plan.remove) await unlink(file);
        for (const folder of plan.empty) await rmdir(folder);
      } finally { release(); }
      await rmdir(dir);
      count++;
    } catch { /* malformed, concurrently changed, or unverifiable: skip */ }
  }
  if (last) await utimes(stamp, new Date(now), new Date(now));
  else await mkdir(stamp, { mode: 0o700 });
  return count;
}
