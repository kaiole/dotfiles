// The two Pi extensions can be installed independently. Only the owning
// interactive Pi talks to Threads; JSON workers never get a ledger handle.
export interface WorkerOwner { assignment: string; revision: number }
export interface WorkerHistory { sessionId: string; owner?: WorkerOwner; unverified: boolean }
export interface WorkerSpec {
  name: string;
  sessionId: string;
  agent: string;
  cwd: string;
  writable: boolean;
  background: boolean;
}

// One lease per invocation, including continuations. No callback may start
// work on a different generation. A false admission keeps the entry queued.
export interface WorkerLease {
  readonly id: string;
  signal: AbortSignal;
  admit(): boolean;
  started(pid: number, signal?: AbortSignal): Promise<void>;
  // False means retire the invocation without exposing its answer to Pi,
  // even in a foreground tool result on an aborted turn.
  finish(status: "done" | "failed" | "cancelled", text: string): Promise<boolean>;
}

export interface WorkerBinding {
  owner: WorkerOwner;
  enqueue(spec: WorkerSpec, signal?: AbortSignal): Promise<WorkerLease>;
  pending(): boolean;
}

// Synchronous handshake on Pi's session-local event bus. The binding is
// resolved again at execution, not cached across turns or session changes.
export interface WorkerLink {
  binding?: () => WorkerBinding | undefined;
  // An offline assignment may still own finished results or need recovery.
  canPrune?: (thread: string, workers: WorkerHistory[]) => boolean;
  closing?: () => void;
  shutdown(): Promise<void>;
  pending(): boolean;
}
