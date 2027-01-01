export type Vendor = "codex" | "claude" | "antigravity";

export type Speed = "fast" | "standard" | "ultrafast" | "flex";
export interface CodexOptions { speed?: Speed; effort?: string }
// Observations from a successful native turn, not claims about a billed tier.
export interface CodexInfo { model?: string; effort?: string; serviceTier?: string; last?: number; window?: number }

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
