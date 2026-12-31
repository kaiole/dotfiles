import { randomUUID } from "node:crypto";
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readTranscript, type Origin } from "./side-context.ts";
import { check } from "./store.ts";
import { processIdentity, type Pane } from "./tmux.ts";

export const marker = "side-background";
export interface Side {
  id: string; file: string; created: string; parent: Origin;
  provider: string; modelId: string; thinking: NonNullable<ExtensionContext["thinkingLevel"]>;
}

// Kept outside Pi's resume/search directories. The marker also catches a
// copy, import or fork opened with ordinary Threads instead of our launcher.
export function sideHistory(agent: string, sm: ExtensionContext["sessionManager"]) {
  return existsSync(join(agent, "sides", `${sm.getSessionId()}.jsonl`)) ||
    sm.getEntries().some(e => e.type === "custom_message" && e.customType === marker);
}

function privatePath(file: string, directory = false) {
  const st = lstatSync(file);
  check((directory ? st.isDirectory() : st.isFile()) && st.uid === process.getuid?.() && !(st.mode & 0o077),
    `Not a private side path: ${file}`);
}

export function validateSide(side: Side) {
  privatePath(side.file);
  const { header, branch } = readTranscript(side.file, "side");
  check(header.type === "session" && header.id === side.id && header.cwd === side.parent.cwd &&
    header.timestamp === side.created && branch.some(e => e.type === "custom_message" && e.customType === marker &&
      (e.details as { id?: string })?.id === side.id), "Missing or mismatched side transcript");
  return branch;
}

export function seed(side: Side, version: number, snapshot: string) {
  const timestamp = side.created;
  const header = { type: "session", version, id: side.id, timestamp, cwd: side.parent.cwd };
  const entries: SessionEntry[] = [
    { type: "model_change", provider: side.provider, modelId: side.modelId, timestamp, id: "00000001", parentId: null },
    { type: "thinking_level_change", thinkingLevel: side.thinking, timestamp, id: "00000002", parentId: "00000001" },
    { type: "custom_message", customType: marker, display: false, details: { id: side.id },
      content: snapshot, timestamp, id: "00000003", parentId: "00000002" },
  ];
  writeFileSync(side.file, [header, ...entries].map(e => JSON.stringify(e) + "\n").join(""), { flag: "wx", mode: 0o600 });
}

interface Row {
  data: string; token: string | null; started: number; question: string | null;
  pid: number | null; birth: string | null; pane: string | null;
}

export function sideIndex(file: string, readOnly = false) {
  privatePath(dirname(file), true);
  privatePath(file);
  return new DatabaseSync(file, { readOnly, timeout: 0 });
}

// Hold the transaction across tmux creation. A child cannot claim its
// single-use ticket until the launching window has verified its exact pane.
export function withSides<T>(agent: string, fn: (db: DatabaseSync, dir: string) => T) {
  const dir = join(realpathSync(agent), "sides");
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700, recursive: true });
  privatePath(dir, true);
  const path = join(dir, "index.db");
  closeSync(openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
  const db = sideIndex(path);
  try {
    db.exec(`PRAGMA busy_timeout=3000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS sides (
        id TEXT PRIMARY KEY, data TEXT NOT NULL, token TEXT UNIQUE, started INTEGER NOT NULL,
        question TEXT, pid INTEGER, birth TEXT, pane TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS side_target ON sides(json_extract(data,'$.parent.id'));
      CREATE TABLE IF NOT EXISTS saves (
        id TEXT PRIMARY KEY, side TEXT NOT NULL, target TEXT NOT NULL, cursor TEXT NOT NULL,
        digest TEXT NOT NULL, body TEXT NOT NULL, receipt TEXT, hold TEXT, UNIQUE(side,cursor)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS incoming ON saves(target) WHERE receipt IS NULL`);
    const result = fn(db, dir);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

export function listSides(db: DatabaseSync) {
  return db.prepare("SELECT data FROM sides ORDER BY started DESC").all().map(row => JSON.parse(String(row.data)) as Side);
}

export function addSide(db: DatabaseSync, side: Side) {
  db.prepare("INSERT INTO sides(id,data,started) VALUES(?,?,?)").run(side.id, JSON.stringify(side), 0);
}

export function openSide(db: DatabaseSync, side: Side, question: string, launch: (token: string) => Pane): Pane {
  const row = db.prepare("SELECT * FROM sides WHERE id=?").get(side.id) as unknown as Row;
  if (row.pid && processIdentity(row.pid) === row.birth) return JSON.parse(row.pane!);
  check(!row.token || Date.now() - row.started > 30000, "Side window still starting; retry in 30 seconds");
  validateSide(side);
  const token = randomUUID();
  db.prepare("UPDATE sides SET token=?,started=?,question=?,pid=NULL,birth=NULL WHERE id=?")
    .run(token, Date.now(), question || null, side.id);
  const pane = launch(token);
  db.prepare("UPDATE sides SET pane=? WHERE id=?").run(JSON.stringify(pane), side.id);
  return pane;
}

export function claimSide(agent: string, token: string, pane: Pane) {
  return withSides(agent, (db, dir) => {
    const row = db.prepare("SELECT * FROM sides WHERE token=?").get(token) as unknown as Row | undefined;
    check(row && row.pane === JSON.stringify(pane) && Date.now() - row.started <= 30000,
      "Unverified side launch. Reopen with /sides.");
    const side = JSON.parse(row.data) as Side;
    check(dirname(side.file) === dir && side.file === join(dir, `${side.id}.jsonl`) && process.cwd() === side.parent.cwd,
      "Side location changed");
    const birth = processIdentity(process.pid);
    check(birth, "Cannot verify side process");
    db.prepare("UPDATE sides SET pid=?,birth=?,token=NULL,question=NULL WHERE token=?").run(process.pid, birth, token);
    return { side, question: row.question };
  });
}
