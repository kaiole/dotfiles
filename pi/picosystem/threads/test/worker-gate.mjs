// Only tui.py holds the other end. EOF at the test proves this tool stopped
// without needing to signal a detached process or guess how long to sleep.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

assert.equal(process.env.PI_SUBAGENT, "1");
assert.equal(process.cwd(), join(process.env.THREADS_TUI_DIR, "parent"));
const gate = createConnection("../worker.sock");
gate.setTimeout(40_000, () => process.exit(1));
if (process.argv.includes("--stream")) {
	// Keep JSON tool updates in flight while the owner dies.
	const output = setInterval(() => console.log("streaming"), 10);
	gate.on("close", () => clearInterval(output));
}
gate.once("data", () => {
	const label = randomUUID();
	writeFileSync("worker.txt", label, { flag: "wx" });
	console.log(label);
	gate.end();
});
