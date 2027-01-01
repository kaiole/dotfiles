import assert from "node:assert/strict";
import test from "node:test";
import { patch, PATCH_LIMIT } from "../patch.ts";

const directory = "/work";
const change = { path: "/work/file", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" };
const item = { type: "fileChange", status: "inProgress", id: "call-1", changes: [change] };
function render(diff: string) {
  return patch({ ...item, changes: [{ ...change, diff }] }, directory)?.details;
}

test("show the directory, each exact action and path, and all diff lines in order", () => {
  const result = patch({ ...item, startedAtMs: 10, completedAtMs: null, changes: [
    change,
    { kind: { type: "add" }, path: 'a "quote"', diff: "first\n\n   \nlast" },
    { kind: { type: "delete" }, path: "old", diff: "trailing LF\n" },
  ] }, directory);
  assert.match(result!.title, /Codex.*once/);
  assert.deepEqual(result!.details.split("\n"), [
    'Directory: "/work"', "Diffs: one JSON string per line; LF between strings.",
    'update "/work/file"', "Diff:", '"@@ -1 +1 @@"', '"-a"', '"+b"', '""',
    'add "a \\"quote\\""', "Diff:", '"first"', '""', '"   "', '"last"',
    'delete "old"', "Diff:", '"trailing LF"', '""',
  ]);
});

test("preserve spaces, line endings, tabs, escapes and non-ASCII without emitting terminal controls", () => {
  const diff = "@@ -1 +1 @@\r\n-\t  \"quotes\" \\t \\n\n+⚡\u200b\u202e\u0085\x1b[2J\0\n \n\n";
  const details = render(diff)!;
  assert.doesNotMatch(details, /[^ -~\n]/);
  const lines = details.split("\nDiff:\n")[1].split("\n");
  assert.equal(lines.map(line => JSON.parse(line)).join("\n"), diff);
  assert.ok(lines.includes('" "'));
  assert.equal(lines.at(-1), '""');
});

test("bound the whole escaped review, not raw text or individual files; never truncate", () => {
  assert.equal(PATCH_LIMIT, 32_768);
  const room = PATCH_LIMIT - render("x")!.length + 1;
  const maximum = "x".repeat(room - 4) + "tail";
  const details = render(maximum)!;
  assert.equal(details.length, PATCH_LIMIT);
  assert.ok(details.endsWith('tail"'));
  assert.equal(render(maximum + "y"), undefined);
  for (const content of ["\n", "\t", "\\", '"', "\x1b", "\u202e"]) assert.equal(render(content.repeat(room)), undefined);
  const half = { ...change, diff: maximum.slice(0, room / 2) };
  assert.equal(patch({ ...item, changes: [half, { ...half, path: "second" }] }, directory), undefined);
});

test("decline stale, ambiguous, wider or incomplete operations as a whole", () => {
  const invalid = [
    null, [], {}, { diff: "" }, { diff: 1 }, { diff: "\ud800" }, { kind: null }, { kind: "update" },
    { kind: { type: "move" } }, { kind: { type: "update", move_path: "elsewhere" } }, { kind: { type: "add", move_path: null } },
    { kind: { type: "update", movePath: "other" } }, { kind: { type: "delete", scope: "root" } },
    { grantRoot: "/" }, { environmentId: "remote" }, { newPath: "other" },
    ...[null, "", " ", "dir/", "/", ".", "../x", "a/./x", "a//x", "ssh://host/path", "\t", "\n", "\x1b[2J", "a\u202eb", "x".repeat(181)].map(path => ({ path })),
  ];
  for (const update of invalid) {
    const bad = !update || Array.isArray(update) || !Object.keys(update).length ? update : { ...change, path: "second", ...update };
    assert.equal(patch({ ...item, changes: [change, bad] }, directory), undefined);
  }
  for (const update of [{ type: "commandExecution" }, { id: "" }, { status: "completed" }, { completedAtMs: 1 },
    { startedAtMs: "now" }, { grantRoot: "/work" }, { changes: null }, { changes: [] }, { changes: [change, change] },
    { changes: [change, { ...change, path: "file" }] }]) {
    assert.equal(patch({ ...item, ...update }, directory), undefined);
  }
  assert.equal(patch(item, directory + "\nother"), undefined);
});
