import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDiff } from "../diff.ts";

test("diff covers the whole repo, combining staged and unstaged edits against HEAD", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-footer-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, env: {
		PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1",
	} });
	const subdir = join(cwd, "nested");
	mkdirSync(subdir);
	git("init", "-q");
	writeFileSync(join(cwd, "file"), "old\n");
	git("add", "file");
	git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
	writeFileSync(join(cwd, "untracked"), "ignored\n");
	assert.equal(await readDiff(subdir), undefined);
	writeFileSync(join(cwd, "file"), "");
	assert.deepEqual(await readDiff(subdir), { files: 1, added: 0, removed: 1 });
	git("add", "file");
	writeFileSync(join(cwd, "file"), "new\nmore\n");
	writeFileSync(join(subdir, "binary"), "\0");
	git("add", "nested/binary");
	assert.deepEqual(await readDiff(subdir), { files: 2, added: 2, removed: 1 });
});
