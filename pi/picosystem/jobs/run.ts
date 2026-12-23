import { closeSync, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

export function plain(text: string) {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\ufff9-\ufffb]/g, "");
}

const MAX_BYTES = 8192;

// Never load the whole log, even for a single very long line.
export function tail(path: string, lines = 100) {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
      const offset = size - bytes.length;
      const length = readSync(fd, bytes, 0, bytes.length, offset);
      let start = 0;
      while (offset && start < length && (bytes[start] & 0xc0) === 0x80) start++;
      // Malformed UTF-8 can expand to three-byte replacement characters.
      const clean = Buffer.from(plain(bytes.toString("utf8", start, length)));
      let cut = Math.max(0, clean.length - MAX_BYTES);
      while ((clean[cut] & 0xc0) === 0x80) cut++;
      const output = clean.toString("utf8", cut).trimEnd().split("\n");
      const omitted = offset || cut || output.length > lines;
      return (omitted ? "[earlier output omitted]\n" : "") + output.slice(-lines).join("\n");
    } finally { closeSync(fd); }
  } catch (error) {
    return `[log unavailable: ${error}]`;
  }
}

export interface Job {
  name: string;
  log: string;
  started: number;
  controller: AbortController;
  done: Promise<void>;
  result?: {
    status: "completed" | "failed" | "cancelled" | "timed out";
    seconds: number;
    exitCode?: number;
    error?: string;
  };
}

export function summary(job: Job) {
  const result = job.result;
  const seconds = result?.seconds ?? Math.floor((Date.now() - job.started) / 1000);
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  const exit = result?.exitCode === undefined ? "" : ` · exit ${result.exitCode}`;
  return `${job.name} · ${result?.status ?? "running"} · ${elapsed}${exit}`;
}

export function start(shell: BashOperations, cwd: string, command: string, name: string, log: string, timeout?: number): Job {
  const fd = openSync(log, "wx", 0o600);
  // Only the job owns this signal. Esc aborts the originating turn, not the process.
  const controller = new AbortController();
  const { signal } = controller;
  const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort("timed out"), timeout * 1000);
  const job: Job = { name, log, started: Date.now(), controller, done: Promise.resolve().then(run) };
  return job;

  async function run() {
    let exitCode: number | undefined;
    let error: string | undefined;
    try {
      const result = await shell.exec(command, cwd, {
        signal,
        onData(chunk) {
          if (signal.aborted) return;
          try { writeFileSync(fd, chunk); }
          catch (err) { error = String(err); controller.abort("failed"); }
        },
      });
      if (result.exitCode === null) error = "Shell ended without an exit code.";
      else exitCode = result.exitCode;
    } catch (err) {
      if (!signal.aborted) error = String(err);
    } finally {
      clearTimeout(timer);
      try { closeSync(fd); } catch (err) { error = String(err); }
    }
    const status = signal.aborted ? signal.reason : error || exitCode !== 0 ? "failed" : "completed";
    job.result = { status, exitCode, error, seconds: Math.round((Date.now() - job.started) / 1000) };
  }
}
