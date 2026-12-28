import { diffOptions, git, options, type Options, withoutFilters } from "../../git.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const PAGE_BYTES = 16 * 1024;
const logOptions = ["--no-color", "--no-show-signature", "--no-notes", "--no-decorate"];
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const strict = { additionalProperties: false };
const path = Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Literal file or directory path relative to the working directory." }));
const ref = (description: string) => Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description }));
const page = {
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER - PAGE_BYTES, description: "Byte offset returned by the preceding page; default 0." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Maximum lines; default 400 (50 for git_log)." })),
};
const paging = " Pages are capped at 16 KiB of Git output. Repeat with the returned offset to continue if the checkout and refs have not changed.";

async function commit(opts: Options, revision: string): Promise<string> {
  if (!revision || revision.startsWith("-") || revision.includes("\0")) throw new Error("Expected a Git commit reference, not an option");
  const { output } = await git(opts, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], 128);
  const oid = output.toString("ascii").trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error("Could not resolve a single Git commit");
  return oid;
}

const paths = (path?: string) => path === undefined ? ["--"] : ["--", path];

async function result(opts: Options, args: string[], params: { offset?: number; limit?: number }, empty: string) {
  const { offset = 0, limit = 400 } = params;
  const { output, full } = await git(opts, args, PAGE_BYTES, offset);
  let end = Math.min(output.length, PAGE_BYTES);
  if (full) {
    // Prefer complete lines; a single long line must still make progress.
    const newline = output.lastIndexOf(10, end - 1);
    if (newline >= 0) end = newline + 1;
    else {
      let boundary = end;
      while (boundary > 0 && (output[boundary] & 0xc0) === 0x80) boundary--;
      if (boundary > 0) end = boundary;
    }
  }
  for (let line = 0, pos = -1; line < limit; line++) {
    pos = output.indexOf(10, pos + 1);
    if (pos < 0 || pos + 1 >= end) break;
    if (line + 1 === limit) end = pos + 1;
  }
  const nextOffset = end < output.length ? offset + end : null;
  let text = output.subarray(0, end).toString("utf8") || (offset ? "No more Git output." : empty);
  if (nextOffset !== null) text += `\n\n[More output: repeat with offset ${nextOffset}.]`;
  return { content: [{ type: "text" as const, text }], details: { nextOffset } };
}

export default function gitTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: "git_status", label: "Git status", annotations,
    description: "List branch and staged, unstaged, and untracked paths. Use read to inspect untracked files; inspect submodule worktrees separately." + paging,
    parameters: Type.Object({ path, ...page }, strict),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const opts = await withoutFilters(options(ctx.cwd, signal));
      return result(opts, ["status", "--porcelain=v1", "--branch", "--untracked-files=all", "--ignore-submodules=dirty",
        "--no-ahead-behind", "--no-show-stash", ...paths(params.path)], params, "No Git status output.");
    },
  });

  pi.registerTool({
    name: "git_diff", label: "Git diff", annotations,
    description: "Inspect tracked changes. With no base, show unstaged changes (staged:true shows the index against HEAD). With base, compare that commit to the working tree, including staged and unstaged changes; staged:true instead compares to the index. With base and head, compare those two commits directly. Untracked files are listed by git_status." + paging,
    parameters: Type.Object({
      base: ref("Starting commit reference, e.g. HEAD or origin/main."),
      head: ref("Ending commit reference; requires base and cannot be combined with staged."),
      staged: Type.Optional(Type.Boolean({ description: "Compare to the index instead of the working tree." })),
      format: Type.Optional(Type.String({ enum: ["patch", "name-status", "stat"], description: "Output format; default patch." })),
      path, ...page,
    }, strict),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { base, head, staged, format, path } = params;
      if (head !== undefined && (base === undefined || staged)) throw new Error("head requires base and cannot be combined with staged");
      let opts = options(ctx.cwd, signal);
      const revisions: string[] = [];
      if (base !== undefined) revisions.push(await commit(opts, base));
      if (head !== undefined) revisions.push(await commit(opts, head));
      if (!staged && head === undefined) opts = await withoutFilters(opts);
      const output = format === "name-status" ? "--name-status" : format === "stat" ? "--stat" : "--patch";
      return result(opts, ["diff", ...diffOptions, output, ...(staged ? ["--cached"] : []), ...revisions, ...paths(path)], params, "No tracked changes.");
    },
  });

  pi.registerTool({
    name: "git_log", label: "Git history", annotations,
    description: "List commits (hash, date, subject) reachable from ref, optionally excluding commits reachable from base." + paging,
    parameters: Type.Object({
      ref: ref("Start at this commit reference; default HEAD."),
      base: ref("Exclude this commit reference and its ancestors."),
      path, ...page,
    }, strict),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const opts = options(ctx.cwd, signal);
      const start = await commit(opts, params.ref ?? "HEAD");
      const exclude = params.base === undefined ? [] : [`^${await commit(opts, params.base)}`];
      return result(opts, ["log", ...logOptions, "--no-patch", "--format=%H %as %s", start, ...exclude, ...paths(params.path)],
        { ...params, limit: params.limit ?? 50 }, "No matching commits.");
    },
  });

  pi.registerTool({
    name: "git_show", label: "Git show", annotations,
    description: "Show one commit's message and patch (against the first parent for merges). An optional literal path limits the patch." + paging,
    parameters: Type.Object({ ref: ref("Commit reference; default HEAD."), path, ...page }, strict),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const opts = options(ctx.cwd, signal);
      const oid = await commit(opts, params.ref ?? "HEAD");
      return result(opts, ["show", ...logOptions, ...diffOptions, "--format=medium", "--diff-merges=first-parent", "--patch",
        oid, ...paths(params.path)], params, "No matching changes.");
    },
  });
}
