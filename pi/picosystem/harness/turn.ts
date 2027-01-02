export type Vendor = "codex" | "claude" | "antigravity";

export type Speed = "fast" | "standard" | "ultrafast" | "flex";
export interface CodexOptions { speed?: Speed; effort?: string }
// Display observations only. The base tier is not a receipt for the turn.
export interface CodexLimit { usedPercent: number; resetsAt: number; windowDurationMins?: number }
export interface CodexInfo {
  model?: string;
  effort?: string;
  efforts?: string[]; // In-memory choices from this thread's provider, never a substitute for validation.
  serviceTier?: string;
  last?: number;
  window?: number;
  limits?: Partial<Record<"primary" | "secondary", CodexLimit>>;
}

export interface Turn {
  codex?: Readonly<CodexOptions>;
  loadedModel?: string; // previous successful thread, not a wire override
  cwd: string;
  text: string;
  model?: string;
  resume?: string;
  signal: AbortSignal;
  delta(text: string): void;
  status(label: string): void;
  confirm(title: string, details: string): Promise<boolean>;
  onCodexInfo?(info: Readonly<CodexInfo>): void;
  onDisconnect?(): void;
}

export interface Result {
  id: string;
  codex?: CodexInfo;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

export type Adapter = (turn: Turn) => Promise<Result>;

// Only static, user-facing messages. Never include CLI output or request data.
export class Failure extends Error {}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(value);
}
