import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getAgentDir, parseFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolvePreloadedSkills, type PreloadedSkill } from "./skills.ts";

export interface Agent {
  name: string;
  description: string;
  tools: string[];
  extensions: string[];
  skills: string[];
  systemPrompt: string;
  source: string;
}

export interface Selection { model: string; thinking: string }

// The CLI accepts fuzzy model matches and clamps unsupported levels. Don't
// silently run a different selection than the one shown to the parent.
export function select(ctx: ExtensionContext, { model, thinking }: Selection): Selection {
  const slash = model?.indexOf("/");
  const found = slash > 0 && ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
  if (!found) throw new Error(`Expected an exact provider/model, got '${model}'.`);
  const levels = getSupportedThinkingLevels(found);
  if (!levels.some((level) => level === thinking)) {
    throw new Error(`Choose a thinking level for ${model}: ${levels.join(", ")}.`);
  }
  return { model, thinking };
}

/** Snapshot capabilities once. Only the selection may change on continuation. */
export interface Loadout extends Selection {
  agent: string;
  tools: string[];
  extensions: string[];
  systemPrompt: string;
  skills: PreloadedSkill[];
  cwd: string;
  approveProject: boolean;
}

// Decide checkout participation from resolved tools, not a profile name
// that a project can override. Treat unknown capabilities as writable.
const readers = new Set(["read", "grep", "find", "ls", "git_status", "git_diff", "git_log", "git_show",
  "mcp__exa__web_search_exa", "mcp__exa__web_fetch_exa"]);
export function writable(loadout: Loadout) {
  return loadout.tools.some(tool => !readers.has(tool));
}

export const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const KEYS = new Set(["name", "description", "tools", "extensions", "skills"]);
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const BUILTIN_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
const bundledDir = fileURLToPath(new URL("../agents/", import.meta.url));
const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

function list(value: unknown, field: string): string[] {
  const raw = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${field} must be a comma-separated string or an array of nonempty strings`);
  }
  return [...new Set(raw.map((item: string) => item.trim()))];
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a nonempty string`);
  return value.trim();
}

export function parseAgent(content: string, file: string): Agent {
  const { frontmatter: f, body } = parseFrontmatter<Record<string, unknown>>(content);
  // An ignored key such as an old `isolation: worktree` would quietly change what the worker may do.
  const unknown = Object.keys(f).filter((key) => !KEYS.has(key));
  if (unknown.length) throw new Error(`Unknown key${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
  const name = optionalString(f.name, "name");
  const description = optionalString(f.description, "description");
  if (!name || !NAME.test(name) || !description) throw new Error("A valid name and description are required");
  const tools = list(f.tools, "tools");
  if (!tools.length) throw new Error("tools must not be empty");
  return {
    name, description, tools,
    extensions: f.extensions === undefined ? [] : list(f.extensions, "extensions").map((p) =>
      p.startsWith("builtin:") ? p : resolve(dirname(file), expandHome(p))),
    skills: f.skills === undefined ? [] : list(f.skills, "skills"),
    systemPrompt: body.trim(),
    source: file,
  };
}

/** The nearest `.pi/<name>` directory at or above cwd, never the global agent home's parent (~/.pi). */
function nearestProjectDir(cwd: string, name: string): string | undefined {
  const globalPi = resolve(getAgentDir(), "..");
  for (let current = resolve(cwd); ; current = dirname(current)) {
    const path = join(current, ".pi", name);
    if (resolve(current, ".pi") !== globalPi && existsSync(path) && statSync(path).isDirectory()) return path;
    if (dirname(current) === current) return undefined;
  }
}

/** Bundled, then global, then the nearest trusted project's profiles; a later file with the same name wins. */
export function discoverAgents(cwd: string, trusted: boolean): { agents: Agent[]; warnings: string[] } {
  const agents = new Map<string, Agent>();
  const warnings: string[] = [];
  const project = trusted ? nearestProjectDir(cwd, "agents") : undefined;
  for (const dir of [bundledDir, join(getAgentDir(), "agents"), ...(project ? [project] : [])]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
      const file = join(dir, name);
      try {
        const agent = parseAgent(readFileSync(file, "utf8"), file);
        agents.set(agent.name, agent);
      } catch (error) {
        // A broken override must not fall back to the less restricted profile it replaces.
        agents.delete(name.slice(0, -3));
        warnings.push(`${file}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
  return { agents: [...agents.values()], warnings };
}

export function resolveLoadout(agent: Agent, pi: ExtensionAPI, ctx: ExtensionContext,
  params: Selection & { cwd?: string }): Loadout {
  const extensions = new Set(agent.extensions);
  const known = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
  for (const name of agent.tools) {
    if (name.startsWith("subagent")) throw new Error(`${agent.source}: workers cannot use '${name}'; subagents do not nest.`);
    if (BUILTIN_TOOLS.has(name)) continue;
    // MCP registration is asynchronous. Resolve these in the worker, not from the parent's current tools.
    if (name.startsWith("mcp__")) {
      if (!extensions.has("builtin:mcp")) throw new Error(`${agent.source}: '${name}' requires an explicit builtin:mcp extension.`);
      continue;
    }
    const source = known.get(name)?.sourceInfo.path;
    if (!source) {
      if (agent.extensions.length) continue; // The worker checks tools from explicit extensions when it loads them.
      throw new Error(`Tool '${name}' is unavailable. Load its extension in the parent or list extensions in ${agent.source}.`);
    }
    if (source.startsWith("builtin:") || isAbsolute(source)) extensions.add(source);
    else throw new Error(`Cannot load '${name}' from ${source} in a worker. List its extension file in ${agent.source}.`);
  }
  const cwd = resolve(ctx.cwd, expandHome(params.cwd ?? ctx.cwd));
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
  return {
    agent: agent.name,
    tools: agent.tools,
    extensions: [...extensions],
    systemPrompt: agent.systemPrompt,
    skills: resolvePreloadedSkills(agent.skills, pi, ctx),
    ...select(ctx, params),
    cwd: realpathSync(cwd),
    // A project's mcp.json can replace the global Exa server, even under the same name.
    approveProject: !extensions.has("builtin:mcp") && cwd === resolve(ctx.cwd) && ctx.isProjectTrusted(),
  };
}
