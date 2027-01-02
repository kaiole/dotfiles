import { run, type Run } from "./child.ts";
import { rpc, RpcError, Unsupported } from "./rpc.ts";
import { Failure, validId, type CodexOptions, type Speed } from "./turn.ts";

export interface Capability { model: string; efforts: string[]; speeds: Speed[] }
type Fields = Record<string, unknown>;
type Request = (method: string, params: Fields) => Promise<Fields>;

// The first product token uses the client's originator but the server's
// version. Later tokens can include unrelated terminal and client versions.
function supportsSpeed(agent: unknown) {
  const version = typeof agent === "string" && /^[\w.-]+\/(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})(?: |$)/.exec(agent);
  return version && (+version[1] > 0 || +version[2] >= 180);
}

export async function initialize(peer: ReturnType<typeof rpc>, active: () => boolean, needsSpeed: boolean) {
  const request: Request = async (method, params) => {
    if (!active()) throw new Failure("Codex request cancelled.");
    try {
      const response = await peer.request(method, params);
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Failure("Invalid Codex response.");
      return response as Fields;
    } catch (error) {
      if (error instanceof RpcError) throw new Failure("Codex rejected the request. Check its version, sign-in, model and thread outside Pi.");
      throw error;
    }
  };
  const { userAgent } = await request("initialize", {
    clientInfo: { name: "pi_harness", title: "Pi Harness", version: "1.0.0" },
    capabilities: { experimentalApi: false, requestAttestation: false, explicitGatewayOauth: true },
  });
  // Old servers may silently ignore serviceTierForTurn, even for Standard.
  if (needsSpeed && !supportsSpeed(userAgent)) {
    throw new Failure("Codex speed controls require CLI 0.180.0 or newer. Check the CLI or use /fast default.");
  }
  peer.notify("initialized", undefined);
  return request;
}

// Reject inside run(), so the same process-group teardown applies to a stalled
// settings probe or pre-turn capability check as to a broken native turn.
async function bounded<T>(operation: Promise<T>) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Failure("Codex model lookup took too long. Check the CLI outside Pi.")), 10_000);
  });
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timer); }
}

const invalid = () => new Failure("Invalid or oversized Codex model list. Check the CLI outside Pi.");
function capability(row: Fields) {
  const efforts = new Set<string>();
  if (Array.isArray(row.supportedReasoningEfforts)) {
    if (row.supportedReasoningEfforts.length > 64) throw invalid();
    for (const option of row.supportedReasoningEfforts) {
      const effort = option?.reasoningEffort;
      if (validId(effort) && effort !== "default") efforts.add(effort);
    }
  }
  // Match only known wire IDs, never marketing text, defaults or the
  // deprecated additionalSpeedTiers. Two Fast routes are not a choice of one.
  const tiers = new Map<Speed, string>([["standard", "default"]]);
  const seen = new Set<Speed>();
  if (Array.isArray(row.serviceTiers)) {
    if (row.serviceTiers.length > 32) throw invalid();
    for (const tier of row.serviceTiers) {
      const id = tier?.id;
      if (id !== "priority" && id !== "fast" && id !== "ultrafast" && id !== "flex") continue;
      const speed: Speed = id === "priority" ? "fast" : id;
      if (seen.has(speed)) tiers.delete(speed);
      else tiers.set(speed, id);
      seen.add(speed);
    }
  }
  return { efforts: [...efforts], tiers };
}

async function models(request: Request, modelProvider?: string) {
  const records = new Map<string, ReturnType<typeof capability>>();
  const seen = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const { data, nextCursor } = await request("model/list", {
      limit: 50, includeHidden: !!modelProvider, ...(modelProvider && { modelProvider }), ...(cursor && { cursor }),
    });
    if (!Array.isArray(data) || data.length > 50) throw invalid();
    for (const row of data) {
      const model = row?.model;
      if (!validId(model) || (!modelProvider && (row.hidden || model === "default"))) continue;
      if (seen.has(model)) records.delete(model); // ambiguous even across pages
      else records.set(model, capability(row));
      seen.add(model);
    }
    if (nextCursor === null) return records;
    if (typeof nextCursor !== "string" || !nextCursor || nextCursor.length > 512 || cursors.has(nextCursor)) throw invalid();
    cursor = nextCursor;
    cursors.add(cursor);
  }
  throw invalid();
}

/** Only for an explicitly consented lookup. No thread, prompt, or callbacks. */
export async function discover(cwd: string, signal: AbortSignal, launch: Run = run): Promise<Capability[]> {
  if (signal.aborted) throw new Failure("Codex model lookup cancelled.");
  return launch("codex", ["app-server", "--stdio"], {
    cwd, text: "", signal, delta() {}, status() {}, async confirm() { return false; },
  }, async child => {
    const peer = rpc(child, { notify() {}, async request() { throw new Unsupported(); } });
    const request = initialize(peer, () => !signal.aborted && !child.signal.aborted, true);
    const records = await bounded(request.then(call => models(call)));
    return Array.from(records, ([model, { efforts, tiers }]) => ({ model, efforts, speeds: [...tiers.keys()] }));
  });
}

/** Validate against the loaded thread, not a cached picker or catalog default. */
export async function validate(request: Request, threadId: string, model: string, provider: string, options: CodexOptions) {
  const { speed, effort } = options;
  const row = (await bounded(models(request, provider))).get(model);
  if (!row) throw new Failure("Codex could not identify one matching model. Check /harness settings or clear overrides.");
  if (effort && !row.efforts.includes(effort)) {
    throw new Failure("Unsupported Codex effort. Check /harness settings or use /harness effort default.");
  }
  if (!speed) return { efforts: row.efforts };
  const tier = row.tiers.get(speed);
  if (!tier) throw new Failure("Unsupported or ambiguous Codex speed. Check /harness settings or use /fast default.");
  // Flex does not use a feature flag; Ultra Fast has its own independent one.
  if (speed === "fast" || speed === "ultrafast") {
    const name = `${speed}_mode`;
    const { data, nextCursor } = await bounded(request("experimentalFeature/list", { threadId, names: [name] }));
    if (nextCursor !== null || !Array.isArray(data) || data.length !== 1 || data[0]?.name !== name || data[0].enabled !== true) {
      throw new Failure("Codex speed is disabled or unavailable for this thread. Check the CLI or use /fast default.");
    }
  }
  return { tier, efforts: row.efforts };
}
