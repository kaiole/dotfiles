import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { git, options } from "../git.ts";
import type { Directive } from "./conversation.ts";
import type { Member } from "./member.ts";
import { check, type Assignment, type Store, type Worktree } from "./store.ts";
import { canDispatch, create, held, sameSelection, type Brief } from "./work.ts";

// Only trusted, local, ordinary Git checkouts. Ignore machine defaults and
// refuse repository settings that could run programs or change with cwd.
async function run(cwd: string, args: string[], signal?: AbortSignal) {
  const opts = options(cwd, signal);
  Object.assign(opts.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" });
  const { output, full } = await git(opts, ["-c", "submodule.recurse=false", "-c", "worktree.useRelativePaths=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], 64 * 1024);
  check(!full, "Git worktree response too large");
  return new TextDecoder("utf-8", { fatal: true }).decode(output);
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const plain = (path: string) => !/[\x00-\x1f\x7f]/.test(path);

// A contended decision can take seconds. Detect a concurrent config install
// or checkout replacement right up to the Git call, without re-resolving HEAD.
function sourceStamp(source: string, gitDir: string, commonDir: string) {
  const paths = [source, join(source, ".git"), gitDir, commonDir, join(commonDir, "config")];
  if (gitDir !== commonDir) paths.push(join(gitDir, "commondir"));
  return paths.map(path => {
    const s = lstatSync(path, { bigint: true });
    check((s.isFile() || s.isDirectory()) && realpathSync(path) === path, "Expected ordinary local Git metadata");
    return `${s.dev}:${s.ino}:${s.isFile() ? s.ctimeNs : ""}`;
  }).join("/");
}

async function preflight(path: string, agentDir: string, signal?: AbortSignal) {
  const source = realpathSync(path);
  const destination = join(realpathSync(agentDir), "thread-worktrees", randomUUID());
  check(plain(source) && plain(destination), "Use paths without control characters");
  const info = await run(source, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir",
    "--verify", "HEAD^{commit}"], signal).catch(error => {
    signal?.throwIfAborted();
    throw new Error("Worktree isolation needs a local Git checkout with a committed HEAD", { cause: error });
  });
  const [root, gitDir, commonDir, base, end, ...extra] = info.split("\n");
  check(root === source && end === "" && !extra.length && oid.test(base) && realpathSync(commonDir) === commonDir,
    "Set cwd to the Git checkout root (not a subdirectory) with ordinary local Git metadata");
  check(![source, commonDir].some(dir => dir === sep || destination.startsWith(dir + sep)), "Agent worktrees must be outside the source checkout and Git directory");
  const registry = join(commonDir, "worktrees");
  const stat = lstatSync(registry, { throwIfNoEntry: false });
  check(!stat || stat.isDirectory(), "Expected a local Git worktrees directory");
  const stamp = sourceStamp(source, gitDir, commonDir);
  const config = await run(source, ["config", "--null", "--name-only", "--list"], signal);
  check(!config.split("\0").some(key => /^(?:filter\.|hook\.|include(?:if)?\.|extensions\.(?:worktreeconfig|partialclone|refstorage)|remote\..*\.promisor|core\.(?:worktree|sparsecheckout|alternaterefscommand)$)/i.test(key)),
    "Unsupported Git settings (filters, hooks, includes, partial/sparse or custom worktrees); supply a prepared cwd instead");
  return { source, commonDir, base, destination, gitDir, stamp };
}

type Plan = Pick<Worktree, "destination" | "commonDir" | "base">;

// Cheap synchronous evidence at reservation, claim and admission. No Git
// processes under the ledger lock. Bind both sides of the registration and
// both directory identities, not just a path that can be reused or redirected.
function identity({ destination, commonDir, base }: Plan, admitted: boolean) {
  function dir(path: string) {
    const stat = lstatSync(path, { bigint: true });
    check(stat.isDirectory() && realpathSync(path) === path, `Changed worktree directory: ${path}`);
    return `${stat.dev}:${stat.ino}`;
  }
  function line(path: string) {
    const stat = lstatSync(path);
    check(stat.isFile() && stat.size <= 8192, `Invalid worktree metadata: ${path}`);
    return readFileSync(path, "utf8").replace(/\n$/, "");
  }
  const admin = join(commonDir, "worktrees", basename(destination));
  const key = `${dir(destination)}/${dir(admin)}`;
  const link = join(destination, ".git");
  check(line(link) === `gitdir: ${admin}` && line(join(admin, "gitdir")) === link &&
    line(join(admin, "commondir")) === "../..", `Changed Git registration: ${destination}`);
  const head = line(join(admin, "HEAD"));
  check(admitted ? oid.test(head) : head === base, `Expected detached HEAD${admitted ? "" : ` at ${base}`} in ${destination}`);
  return key;
}

export function verifyWorktree(db: Store, thread: string, claiming = false) {
  const tree = db.worktree(thread);
  if (!tree) return;
  if (claiming) {
    // The tmux server may have been started from inside a Git operation.
    const redirect = Object.keys(process.env).find(k =>
      /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG_COUNT|CONFIG_PARAMETERS)$/.test(k));
    check(!redirect, `Remove ${redirect} from the launch environment before using a managed checkout`);
  }
  const t = db.thread(thread)!;
  check(tree.phase === "ready" && t.cwd === tree.destination && t.checkout === t.cwd,
    "Unverified worktree; inspect, cancel and use a fresh decision key");
  const job = db.get<Assignment>("SELECT * FROM assignments WHERE thread=?", thread)!;
  check(identity(tree, !!job.admitted) === tree.identity, `Replaced worktree: ${t.cwd}`);
}

function prepareDirectory(destination: string) {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = lstatSync(parent);
  check(stat.isDirectory() && realpathSync(parent) === parent && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    `Not a private directory: ${parent}`);
  mkdirSync(destination, { mode: 0o700 }); // exclusive, even if an existing directory is empty
}

export function worktreeStatus(tree: Worktree) {
  const state = tree.phase === "ready" ? "Retained; integrate manually and preserve commits before manual cleanup."
    : "Not dispatchable. Git may have run; inspect before cancellation and use a fresh key, never replay.";
  return `Worktree ${tree.phase}: ${tree.source} → ${tree.destination} (detached; base ${tree.base}; committed files only). ` +
    (tree.error ? `${tree.error}. ` : "") + state;
}

type Request = Omit<Brief, "checkout">;

function prior(db: Store, parent: Assignment, request: Request, intent: string) {
  const job = db.get<Assignment>("SELECT * FROM assignments WHERE parent=? AND decision=?", parent.id, request.key);
  if (job) check(db.worktree(job.thread)?.intent === intent && sameSelection(job, request), "Decision key already taken. Inspect thread_status.");
  return job;
}

function gate(db: Store, parent: Assignment, job: Assignment, owner: string) {
  const tree = db.worktree(job.thread)!;
  check(tree.phase === "preparing" && tree.owner === owner && tree.revision === parent.revision &&
    job.parent === parent.id && job.revision === 1 && job.state === "planned" && !held(db, job) && canDispatch(db, parent),
    "Preparation stopped or assignment changed");
}

export async function createWorktree(m: Member, request: Request, directive?: Directive, signal?: AbortSignal,
  validateSelection?: () => void) {
  check(!request.reuse && !request.planned && !request.parallel,
    "Worktree isolation requires a fresh, ready assignment without parallel; prepare a cwd yourself or delegate later");
  const path = resolve(m.ctx.cwd, request.cwd);
  const intent = createHash("sha256").update(JSON.stringify([path, request.name, request.brief,
    request.constraints ?? "", request.priority ?? 0])).digest("hex");
  // Look up the original request before inspecting a potentially changed or
  // missing source. The unique parent/key decision below is authoritative.
  if (m.current()) {
    const job = await m.decide((db, parent) => prior(db, parent, request, intent));
    if (job) return job;
  }
  validateSelection?.();
  const plan = await preflight(path, m.agentDir, signal);
  const { destination, source, commonDir, base } = plan;
  const { job, inserted } = await m.decide((db, parent) => {
    signal?.throwIfAborted();
    const existing = prior(db, parent, request, intent);
    if (existing) return { job: existing, inserted: false };
    const job = create(db, parent, { ...request, cwd: destination, checkout: destination, planned: true });
    db.run(`INSERT INTO worktrees(thread,intent,source,commonDir,base,destination,owner,revision,phase)
      VALUES(?,?,?,?,?,?,?,?,'preparing')`, job.thread, intent, source, commonDir, base, destination, m.token, parent.revision);
    gate(db, parent, job, m.token);
    return { job, inserted: true };
  }, directive);
  if (!inserted) return job;

  try {
    // Never put the effect in a retryable callback or let the scheduler
    // prepare a second time after an abort, lost writer or ambiguous result.
    await m.decide((db, parent) => gate(db, parent, db.job(job.id), m.token));
    signal?.throwIfAborted();
    check(sourceStamp(source, plan.gitDir, commonDir) === plan.stamp, "Source or Git configuration changed during preparation");
    prepareDirectory(destination);
    await run(source, ["worktree", "add", "--quiet", "--detach", "--", destination, base], signal);
    const key = identity(plan, false);
    return await m.decide((db, parent) => {
      signal?.throwIfAborted();
      gate(db, parent, db.job(job.id), m.token);
      db.run("UPDATE worktrees SET phase='ready',identity=? WHERE thread=?", key, job.thread);
      db.run("UPDATE assignments SET state='queued' WHERE id=?", job.id);
      return db.job(job.id);
    });
  } catch (error) {
    // Recording a hold doesn't require an active turn or grant. Never
    // rewrite the assignment or the reason for an intervening human stop.
    return m.guard(() => m.write(db => {
      db.holdWorktree(job.thread, String(error).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 512));
      return db.job(job.id);
    }));
  }
}
