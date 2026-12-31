import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

export type Pane = { server: string; session: string; window: string; pane: string };
type Launch = { cwd: string; agentDir: string; id: string; file: string | null; token: string };
const sync = { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL" } as const;

/** Compare with the saved birth, never infer death from an unreadable process table. */
export function processIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error("Invalid process ID");
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command in parentheses may contain whitespace and ')' itself.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (["Z", "X", "x"].includes(fields[0])) return null;
      const ticks = fields[19]; // starttime, field 22
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (boot && /^\d+$/.test(ticks)) return `${boot}:${pid}:${ticks}`;
    } else if (process.platform === "darwin") {
      const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "state=", "-o", "lstart="], {
        ...sync, env: { LC_ALL: "C", TZ: "UTC0" },
      });
      if (ps.error) throw ps.error;
      const match = ps.stdout.trim().match(/^(\S+)\s+(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d{4})$/);
      if (ps.status === 0 && match) return match[1].startsWith("Z") ? null : `${pid}:${match[2]}`;
    }
    throw new Error(`Cannot identify process ${pid}`);
  } catch (error) {
    try { process.kill(pid, 0); } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === "ESRCH") return null;
    }
    throw error;
  }
}

// $TMUX ends in server PID, session number. Store socket, PID, server birth
// instead: every ID can recur on server restart. Socket names may contain ','.
const address = /^(\/.*),([1-9]\d*),(\d+)$/;
const threads = "_pi_threads";
const routed = "#{?#{==:#{@ros_container}#{default-command},},0,1}";
const format = `#{pid},#{start_time} #{session_id} #{window_id} #{pane_id} #{pane_dead} ${routed} ` +
  "#{window_active_clients} #{window_width} #{window_height}";

function tmux(socket: string, ...args: string[]): string {
  const result = spawnSync("tmux", ["-u", "-N", "-S", socket, ...args], {
    ...sync, env: { PATH: process.env.PATH },
  });
  if (result.error) throw result.error;
  // Avoid printing the command line (in particular the startup token).
  if (result.status !== 0) throw new Error(`tmux ${args[0]} failed: ${result.stderr.trim() || result.signal}`);
  return result.stdout.trim();
}

function parse(socket: string, row: string) {
  if (!row) return;
  const match = row.match(/^(\d+,\d+) (\$\d+) (@\d+) (%\d+) ([01]) ([01]) (\d+) (\d+) (\d+)$/);
  if (!match) throw new Error("Unexpected tmux pane information");
  const [, birth, session, window, pane, dead, routed, viewers, width, height] = match;
  if (dead === "1") return;
  return { location: { server: `${socket},${birth}`, session, window, pane }, routed: routed === "1", viewers, width, height };
}

// A qualified display-message target can silently fall back, or even report a
// pane ID paired with the wrong window. Ask for actual membership instead.
function lookup(socket: string, pid: string, session: string, pane: string) {
  if (!/^\$\d+$/.test(session) || !/^%\d+$/.test(pane)) return;
  if (!statSync(socket, { throwIfNoEntry: false })?.isSocket()) return;
  const filter = `#{&&:#{==:#{session_id},${session}},#{==:#{pane_id},${pane}}}`;
  try {
    const found = parse(socket, tmux(socket, "list-panes", "-a", "-f", filter, "-F", format));
    if (found?.location.server.startsWith(`${socket},${pid},`)) return found;
  } catch (error) {
    if (processIdentity(Number(pid)) === null) return;
    throw error;
  }
}

function current() {
  const parts = process.env.TMUX?.match(address);
  if (!parts || !process.env.TMUX_PANE) return;
  const [, socket, pid, session] = parts;
  return lookup(socket, pid, `$${session}`, process.env.TMUX_PANE);
}

export function here(): Pane | undefined {
  return current()?.location;
}

function same(a: Pane | undefined, b: Pane): boolean {
  return !!a && a.server === b.server && a.session === b.session && a.window === b.window && a.pane === b.pane;
}

function verified(pane: Pane) {
  const parts = pane.server.match(address);
  if (!parts) return;
  const found = lookup(parts[1], parts[2], pane.session, pane.pane);
  if (same(found?.location, pane)) return found;
}

export function alive(pane: Pane): boolean {
  return !!verified(pane);
}

// A detached session still has an active window. Defer automatic shutdown
// while anyone is actually viewing it, including through a linked window.
export function canAutoClose(pane: Pane): boolean {
  return verified(pane)?.viewers === "0";
}

function destination(socket: string, server: string): string | undefined {
  const row = tmux(socket, "list-sessions", "-f", `#{==:#{session_name},${threads}}`, "-F",
    `#{pid},#{start_time} #{session_id} ${routed} #{session_grouped} #{==:#{@pi_threads},1}`);
  if (!row) {
    // A host coordinator can override global routing that a new session would inherit.
    if (tmux(socket, "show-options", "-gqv", "default-command", ";", "show-options", "-gqv", "@ros_container")) {
      throw new Error("Cannot launch threads across custom tmux routing");
    }
    return;
  }
  const match = row.match(/^(\d+,\d+) (\$\d+) 0 0 1$/);
  if (!match || `${socket},${match[1]}` !== server) {
    throw new Error(`Reserved tmux session ${threads} is not owned by Threads or has custom routing or grouping`);
  }
  return match[2];
}

function launcher(parent: Pane, cwd: string, agentDir: string) {
  const source = current();
  if (!source || !same(source.location, parent)) throw new Error("Not in the coordinator's tmux pane");
  const [, socket, pid] = parent.server.match(address)!;
  // Explicit argv bypasses default-command (including the ROS launcher).
  if (source.routed || process.env.container || process.env.CONTAINER_ID || process.env.DISTROBOX_ENTER_PATH ||
      (process.platform === "linux" && ["mnt", "pid", "user", "net"].some(ns =>
        readlinkSync(`/proc/self/ns/${ns}`) !== readlinkSync(`/proc/${pid}/ns/${ns}`)))) {
    throw new Error("Cannot launch threads across container or custom tmux routing");
  }
  const cli = process.argv[1] && realpathSync(process.argv[1]); // also resolves the managed .bin/pi symlink
  if (!cli || !/^cli\.[cm]?[jt]s$/.test(basename(cli))) throw new Error("Start threads from the Node Pi CLI");
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory() || !isAbsolute(agentDir) || !statSync(agentDir).isDirectory()) {
    throw new Error("Expected absolute working and agent directories");
  }
  accessSync(cwd, constants.X_OK); // tmux otherwise silently falls back to $HOME
  return { source, socket, cli };
}

export function launchSide(parent: Pane, cwd: string, agentDir: string, script: string, sdk: string, token: string) {
  const { socket } = launcher(parent, cwd, agentDir);
  const args = ["-dP", "-t", `${parent.session}:`, "-F", format, "-c", cwd.replaceAll("#", "##"),
    "-e", `PI_CODING_AGENT_DIR=${agentDir}`, "-e", `PI_SIDE_TOKEN=${token}`, "-e", "PI_OFFLINE=1",
    "-e", "PI_THREADS_TOKEN=", "-e", "PI_SUBAGENT=0",
    "--", process.execPath, "--experimental-strip-types", script, sdk].map(arg => arg.replace(/;$/, "\\;"));
  const child = parse(socket, tmux(socket, "new-window", ...args));
  if (!child || child.routed || child.location.server !== parent.server ||
    child.location.session !== parent.session) throw new Error("Unverified side window");
  return child.location;
}

export function launch(parent: Pane, { cwd, agentDir, id, file, token }: Launch): Pane {
  const { source, socket, cli } = launcher(parent, cwd, agentDir);
  if (file !== null && (!isAbsolute(file) || !statSync(file).isFile())) throw new Error("Missing session file");
  if (!token || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(id)) throw new Error("Invalid thread launch");

  // Only -c expands formats. Even with direct argv tmux treats a trailing
  // semicolon as a command separator. Never put the token in pane_start_command.
  // A stale global headless-worker flag would disable the launch handshake.
  const env = { PI_THREADS_TOKEN: token, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT: "0",
    ...(process.env.PI_OFFLINE === "1" ? { PI_OFFLINE: "1" } : {}) };
  const args = ["-dP", "-F", format, "-c", cwd.replaceAll("#", "##"),
    ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    "--", process.execPath, cli, ...(file === null ? ["--session-id", id] : ["--session", file])]
    .map(arg => arg.replace(/;$/, "\\;"));

  for (let attempt = 0; ; attempt++) {
    const session = destination(socket, parent.server);
    let row: string;
    try {
      // No per-session overrides should survive between launches. For example,
      // inheriting PI_SUBAGENT from another client would disable Threads.
      if (session && tmux(socket, "show-environment", "-t", session)) {
        throw new Error(`Reserved tmux session ${threads} has a custom environment`);
      }
      // The first Pi *is* the first window. Unlike new-window, new-session -e
      // sets session variables: remove them in the same command group, before
      // publishing our marker. Don't import a visiting client's environment.
      row = session ? tmux(socket, "new-window", "-t", `${session}:`, ...args) :
        tmux(socket, "new-session", "-E", "-s", threads, "-x", source.width, "-y", source.height, ...args,
          ...Object.keys(env).flatMap(key => [";", "set-environment", "-u", "-t", `=${threads}`, key]),
          ";", "set-option", "-t", `=${threads}:`, "update-environment", "",
          ";", "set-option", "-t", `=${threads}:`, "@pi_threads", "1");
    } catch (error) {
      // Another coordinator created the session, or its last window just
      // exited. Retry only a definite pre-spawn failure, never a timeout.
      const races = session ? [`tmux new-window failed: can't find session: ${session}`,
        `tmux show-environment failed: no such session: ${session}`] : [`tmux new-session failed: duplicate session: ${threads}`];
      if (attempt < 2 && error instanceof Error && races.includes(error.message)) continue;
      throw error;
    }
    const child = parse(socket, row);
    if (!child || child.routed || child.location.server !== parent.server ||
        (session && child.location.session !== session)) throw new Error("Unverified tmux launch");
    return child.location;
  }
}

/** Explicit user navigation only; never called as part of dispatch. */
export function focus(pane: Pane): void {
  const source = here();
  if (!source || source.server !== pane.server || !alive(pane)) throw new Error("Thread pane unavailable on this server");
  const socket = pane.server.match(address)![1];
  const window = `${pane.session}:${pane.window}`;
  const target = `${window}.${pane.pane}`;
  if (source.session === pane.session) {
    tmux(socket, "select-window", "-t", window, ";", "select-pane", "-t", target);
  } else {
    const tty = tmux(socket, "list-clients", "-t", source.session, "-F", "#{client_tty}");
    if (!/^\/dev\/[^\s;]+$/.test(tty)) throw new Error("Cannot identify a single tmux client to switch");
    tmux(socket, "switch-client", "-E", "-c", tty, "-t", target);
  }
}
