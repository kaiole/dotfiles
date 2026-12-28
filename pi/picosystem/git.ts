import { spawn } from "node:child_process";

const TIMEOUT_MS = 15_000;
const gitOptions = [
  "--no-pager", "--no-optional-locks", "--literal-pathspecs",
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
];
export const diffOptions = [
  "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative",
  "--ignore-submodules=dirty", "--submodule=short",
];

export interface Options { cwd: string; signal?: AbortSignal; env: NodeJS.ProcessEnv }

export function options(cwd: string, signal?: AbortSignal): Options {
  // Inherited Git overrides can redirect the checkout or change execution and output.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { cwd, signal, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } };
}

export function git(opts: Options, args: string[], maxBytes: number, offset = 0, allowedCodes = [0]) {
  opts.signal?.throwIfAborted();
  return new Promise<{ output: Buffer; full: boolean }>((resolve, reject) => {
    const child = spawn("git", [...gitOptions, ...args], { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let skipped = 0, kept = 0, stderr = Buffer.alloc(0);
    let timedOut = false;
    const stop = () => child.kill("SIGKILL");
    const timer = setTimeout(() => { timedOut = true; stop(); }, TIMEOUT_MS);
    opts.signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      const skip = Math.min(chunk.length, offset - skipped);
      skipped += skip;
      const keep = Math.min(chunk.length - skip, maxBytes + 1 - kept);
      if (keep > 0) chunks.push(chunk.subarray(skip, skip + keep));
      kept += keep;
      if (kept > maxBytes) stop();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr = Buffer.concat([stderr, chunk.subarray(0, 4096 - stderr.length)]);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
      if (opts.signal?.aborted) return reject(opts.signal.reason);
      if (timedOut) return reject(new Error(`git ${args[0]} timed out`));
      const full = kept > maxBytes;
      if (!(full && signal === "SIGKILL") && (code === null || !allowedCodes.includes(code))) {
        return reject(new Error(`git ${args[0]} failed: ${stderr.toString("utf8").trim() || signal || code}`));
      }
      resolve({ output: Buffer.concat(chunks, kept), full });
    });
  });
}

export async function withoutFilters(opts: Options): Promise<Options> {
  // Working-tree status/diff can run clean or process filters during normalization,
  // even with --no-ext-diff and --no-textconv. Neutralize configured drivers.
  const { output, full } = await git(opts, ["config", "--null", "--name-only", "--get-regexp",
    "^filter\\..*\\.(clean|process|required)$"], 64 * 1024, 0, [0, 1]);
  if (full) throw new Error("Too many Git filter settings to inspect the working tree safely");
  const decoded = output.toString("utf8");
  if (!Buffer.from(decoded).equals(output)) throw new Error("Cannot safely disable non-UTF-8 Git filter settings");
  const keys = [...new Set(decoded.split("\0").filter(Boolean))];
  const env: NodeJS.ProcessEnv = { ...opts.env, GIT_CONFIG_COUNT: String(keys.length) };
  keys.forEach((key, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = key.endsWith(".required") ? "false" : "";
  });
  return { ...opts, env };
}
