import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

export function stubs() {
	const root = mkdtempSync(join(tmpdir(), "pi-woke-test-"));
	const path = process.env.PATH;
	process.env.PATH = root;
	after(() => {
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});
	for (const binary of ["caffeinate", "systemd-inhibit"]) {
		// Execute the actual holder on its private stdin, like the real tools.
		writeFileSync(join(root, binary), `#!/bin/sh
set -eu
case "$1" in
	-i) shift ;;
	--what=idle) while [ "$1" != -- ]; do shift; done; shift ;;
	*) exit 2 ;;
esac
lock="${root}/lock-${binary}-$$"
trap '/bin/rm -f "$lock"' EXIT
: > "$lock"
"$@"
`, { mode: 0o755 });
	}
	return { root, locks: () => readdirSync(root).filter(name => name.startsWith("lock-")) };
}

export async function eventually(check: () => boolean) {
	for (let i = 0; i < 100; i++) {
		if (check()) return;
		await delay(20);
	}
	assert.ok(check(), "condition did not become true");
}
