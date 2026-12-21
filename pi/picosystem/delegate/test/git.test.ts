import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import gitTools from "../src/git.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "delegate-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test",
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git("init", "--quiet", "--initial-branch=main");
  const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
  const commit = (subject: string) => {
    git("add", "--all");
    git("commit", "--quiet", "--no-gpg-sign", "--message", subject);
    return git("rev-parse", "HEAD").trim();
  };
  const tools = new Map<string, ToolDefinition>();
  gitTools({ registerTool: (tool) => tools.set(tool.name, tool as ToolDefinition) } as Pick<ExtensionAPI, "registerTool"> as ExtensionAPI);
  const call = async (name: string, params: Record<string, unknown> = {}, options: { cwd?: string; signal?: AbortSignal } = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, name);
    const result = await tool.execute("git-test", params, options.signal, undefined, { cwd: options.cwd ?? dir } as ExtensionToolContext);
    const block = result.content[0];
    assert.equal(block.type, "text");
    const { nextOffset } = result.details as { nextOffset: number | null };
    const notice = `\n\n[More output: repeat with offset ${nextOffset}.]`;
    if (nextOffset !== null) assert.ok(block.text.endsWith(notice));
    return { text: nextOffset === null ? block.text : block.text.slice(0, -notice.length), nextOffset };
  };
  return { dir, git, write, commit, call, tools };
}

test("reports staged, unstaged, and untracked paths and diffs review base through the working tree", async (t) => {
  const { dir, git, write, commit, call, tools } = setup(t);
  assert.deepEqual([...tools.keys()], ["git_status", "git_diff", "git_log", "git_show"]);
  write("file", "initial\n");
  const base = commit("initial");
  write("file", "initial\ncommitted\n");
  commit("add committed line");
  write("file", "initial\ncommitted\nstaged\n");
  git("add", "file");
  write("file", "initial\ncommitted\nstaged\nunstaged\n");
  mkdirSync(join(dir, "new"));
  write("new/file", "untracked\n");
  assert.match((await call("git_status")).text, /^## main\nMM file\n\?\? new\/file\n$/);
  assert.match((await call("git_diff")).text, /^\+unstaged$/m);
  assert.doesNotMatch((await call("git_diff")).text, /^\+staged$/m);
  const staged = (await call("git_diff", { staged: true })).text;
  assert.match(staged, /^\+staged$/m);
  assert.doesNotMatch(staged, /unstaged/);
  const review = (await call("git_diff", { base })).text;
  assert.match(review, /^\+committed\n\+staged\n\+unstaged$/m);
  assert.doesNotMatch(review, /untracked/);
  assert.match((await call("git_diff", { base, staged: true })).text, /^\+committed\n\+staged$/m);
  assert.equal((await call("git_diff", { base, head: "HEAD", format: "name-status" })).text, "M\tfile\n");
  assert.match((await call("git_diff", { base, head: "HEAD", format: "stat" })).text, /1 insertion/);
  assert.equal((await call("git_diff", { path: "new/file" })).text, "No tracked changes.");
});

test("reads history and one commit; references cannot become flags and paths stay literal", async (t) => {
  const { dir, write, commit, call } = setup(t);
  mkdirSync(join(dir, "sub"));
  write("sub/--output=marker", "option-like filename\n");
  write("sub/[a]", "literal brackets\n");
  write("sub/a", "not brackets\n");
  const base = commit("initial");
  write("sub/[a]", "changed brackets\n");
  write("sub/a", "changed other file\n");
  const head = commit("next commit");
  const log = await call("git_log", { base, limit: 1 });
  assert.match(log.text, new RegExp(`^${head} \\d{4}-\\d{2}-\\d{2} next commit\n$`));
  assert.equal(log.nextOffset, null);
  const scoped = await call("git_show", { ref: head, path: "[a]" }, { cwd: join(dir, "sub") });
  assert.match(scoped.text, /^\+changed brackets$/m);
  assert.doesNotMatch(scoped.text, /changed other file/);
  assert.match((await call("git_show", { ref: base, path: "sub/--output=marker" })).text, /^\+option-like filename$/m);
  await assert.rejects(call("git_show", { ref: "--output=marker" }), /commit reference/);
  await assert.rejects(call("git_log", { ref: "HEAD..HEAD" }), /rev-parse failed/);
  await assert.rejects(call("git_diff", { head }), /head requires base/);
  await assert.rejects(call("git_diff", { base, head, staged: true }), /head requires base/);
  assert.equal(existsSync(join(dir, "marker")), false);
});

test("disables Git helpers and leaves the index alone", async (t) => {
  const { dir, git, write, commit, call } = setup(t);
  write("file", "initial\n");
  write("process-file", "initial\n");
  commit("initial");
  write("file", "changed\n");
  write("process-file", "changed\n");
  write(".gitattributes", "file diff=spy filter=spy\nprocess-file filter=process-spy\n");
  const marker = join(dir, "ran-helper");
  const command = "touch ran-helper";
  write(".git/fsmonitor", `#!/bin/sh\n${command}\n`);
  chmodSync(join(dir, ".git", "fsmonitor"), 0o700);
  git("config", "core.fsmonitor", ".git/fsmonitor");
  git("config", "diff.external", command);
  git("config", "diff.spy.textconv", command);
  git("config", "filter.spy.clean", command);
  git("config", "filter.spy.required", "true");
  git("config", "filter.process-spy.process", command);
  git("config", "core.pager", command);
  git("config", "log.showSignature", "true");
  const index = join(dir, ".git", "index");
  const original = readFileSync(index);
  const old = new Date(1_000);
  utimesSync(index, old, old);
  const mtime = statSync(index).mtimeMs;
  assert.match((await call("git_status")).text, /^ M file$/m);
  assert.match((await call("git_diff", { base: "HEAD" })).text, /^\+changed$/m);
  assert.match((await call("git_show", { path: "file" })).text, /^\+initial$/m);
  assert.match((await call("git_log")).text, /initial/);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(index), original);
  assert.equal(statSync(index).mtimeMs, mtime);
  assert.equal(existsSync(`${index}.lock`), false);
});

test("paginates by lines and bytes, including across a long UTF-8 line", async (t) => {
  const { git, write, commit, call } = setup(t);
  write("file", "init\n");
  commit("first");
  write("file", "next\n");
  commit("second");
  const first = await call("git_log", { limit: 1 });
  assert.ok(first.nextOffset);
  assert.match(first.text, /second\n$/);
  const second = await call("git_log", { limit: 1, offset: first.nextOffset });
  assert.match(second.text, /first\n$/);
  assert.equal(second.nextOffset, null);

  write("file", `${"🐈".repeat(12_000)}\nlast line\n`);
  let text = "";
  let offset = 0;
  for (let n = 0; ; n++) {
    assert.ok(n < 10, "pagination must make progress");
    const page = await call("git_diff", { offset });
    const bytes = Buffer.byteLength(page.text);
    assert.ok(bytes <= 16 * 1024);
    assert.ok(!page.text.includes("�"));
    text += page.text;
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, offset + bytes);
    assert.ok(bytes > 0);
    offset = page.nextOffset;
  }
  assert.equal(text, git("diff", "--no-color", "--no-ext-diff", "--no-textconv"));
});

test("rejects commands outside a repository and respects cancellation", async (t) => {
  const { dir, call } = setup(t);
  const nonRepo = mkdtempSync(join(tmpdir(), "delegate-git-nonrepo-"));
  t.after(() => rmSync(nonRepo, { recursive: true, force: true }));
  await assert.rejects(call("git_status", {}, { cwd: nonRepo }), /not a git repository/);
  await assert.rejects(call("git_diff", {}, { cwd: dir, signal: AbortSignal.abort() }), { name: "AbortError" });
});
