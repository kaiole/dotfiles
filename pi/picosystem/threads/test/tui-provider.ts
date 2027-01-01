// Scripted model for tui.py. Decisions use only model-visible text, not the threads store.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
	createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type Message, type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const root = process.env.THREADS_TUI_DIR!;
const cwd = join(root, "child checkout");
const worker = process.env.PI_SUBAGENT === "1";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function trace(event: string) {
	// Headless Pi inherits the owner's TMUX_PANE, but not its settlement lifecycle.
	appendFileSync(join(root, "events"), `${worker ? "worker" : process.env.TMUX_PANE} ${event}\n`);
}

function text({ content }: Message) {
	return typeof content === "string" ? content : content.filter(c => c.type === "text").map(c => c.text).join("\n");
}

function respond(messages: Message[]): ToolCall | string {
	function call(name: string, args: ToolCall["arguments"]): ToolCall {
		assert(getCurrentTools(messages).some(tool => tool.name === name), `Missing tool: ${name}`);
		if (name === "thread_create" && !args.reuse && !users.includes("SELECTION_ROOT") && !users.includes("VIRTUAL_ROOT")) {
			args = { model: "threads-test/mock", thinking: "off", ...args };
		}
		return { type: "toolCall", id: randomUUID(), name, arguments: args };
	}
	const users = messages.filter(m => m.role === "user").map(text).join("\n");
	const results = messages.filter(m => m.role === "toolResult");
	const result = results.at(-1);
	const systemText = JSON.stringify(messages.filter(m => m.role === "system"));
	if (worker) {
		assert.equal(process.env.PI_OFFLINE, "1");
		assert.equal(process.env.HOME, root);
		assert.equal(process.cwd(), join(root, "parent"));
		assert(process.argv.includes("--no-extensions") && process.argv.some(a => a.endsWith("/tui-provider.ts")));
		if (users.includes("PROFILE_ROOT")) {
			const profile = users.match(/CHECK_PROFILE:(\w+)/)?.[1];
			assert.match(users, /Headless worker:/);
			const tools = getCurrentTools(messages).map(t => t.name).sort().join(",");
			if (result) {
				assert(!result.isError, text(result));
				if (profile === "web") assert.match(text(result), /offline web_search_exa/);
				return `Checked profile:${profile}.`;
			}
			if (profile === "workspace") {
				assert.equal(tools, "bash,edit,find,grep,ls,read,write");
				return call("bash", { command: "node ../worker-gate.mjs", timeout: 45 });
			}
			if (profile === "readonly") {
				assert.equal(tools, "find,git_diff,git_log,git_show,git_status,grep,ls,read");
				return call("read", { path: "worker.txt" });
			}
			assert.equal(profile, "web");
			assert.equal(tools, "mcp__exa__web_fetch_exa,mcp__exa__web_search_exa");
			return call("mcp__exa__web_search_exa", {});
		}
		assert.match(systemText, /GATED_PROFILE/);
		assert.match(users, /WORKER_TASK/);
		assert.match(users, /BACKGROUND_ROOT/); // inherited directive, not just the worker task
		if (users.includes("WORKER_TASK:second")) {
			if (!users.includes("REVIEW_SECOND")) return "Second answer.";
			assert.equal(users.split("Headless worker:").length, 3);
			return "Continuation verified.";
		}
		if (!result) {
			const command = "node ../worker-gate.mjs" + (users.includes("BACKGROUND_ROOT:KILL") ? " --stream" : "");
			return call("bash", { command, timeout: 45 });
		}
		assert(!result.isError, text(result));
		assert.match(text(result).trim(), /^[a-f0-9-]+$/);
		return `Worker answer:${text(result).trim()}`;
	}
	if (users.includes("JOB_PREVIEW")) {
		if (!result) return call("thread_status", {});
		assert(!result.isError, text(result));
		if (users.includes("FORK_JOB")) {
			return result.toolName === "job" ? "Fork job started." : call("job", { name: "fork", command: "echo ok" });
		}
		if (results.length === 1) {
			assert.match(text(result), /No admitted assignment/);
			return call("job", { name: "after-status", command: "node -e 'setTimeout(() => {}, 45000)'", timeout: 50 });
		}
		if (result.toolName === "job") {
			assert.match(text(result), /Started job after-status/);
			return users.includes("CHECK_AGAIN") ? call("thread_status", {}) : "Job running.";
		}
		assert.match(text(result), /"id":"[^"]+","text":"JOB_PREVIEW"/);
		return "Reviewed during job.";
	}
	if (users.includes("JOB_GUARD")) {
		if (!result) return call("job", { name: "pending", command: "node -e 'setTimeout(() => {}, 45000)'", timeout: 50 });
		if (results.length === 1) {
			assert.match(text(result), /Started job pending/);
			return call("thread_create", { key: "blocked", name: "blocked", cwd: ".", planned: true, brief: "Do not start" });
		}
		if (results.length <= 3) {
			assert(result.isError && /standalone jobs/.test(text(result)), text(result));
			if (results.length === 2) return call("thread_handoff", { summary: "Too early", next: "Do not start" });
		} else assert.match(text(result), /standalone session/);
		const attempt = users.split("TRY_JOB").length - 1;
		if (results.length < 3 + attempt) return call("codemode", {
			code: `return await tools.job({ name: "probe${attempt}", command: "echo unexpected" })`,
		});
		return attempt ? `Job ${attempt} denied.` : "Threads denied.";
	}
	if (users.includes("PROFILE_ROOT")) {
		if (!result) return call("thread_create", { key: "later", name: "later", cwd: ".", brief: "DISPATCH_CHILD" });
		const profiles = ["workspace", "readonly", "web"];
		if (result.toolName !== "thread_handoff") {
			assert(!result.isError, text(result));
			const agent = profiles[results.length - 1];
			if (agent) return call("subagent", {
				agent, model: "threads-test/mock", thinking: "off", background: true, name: agent, task: `CHECK_PROFILE:${agent}`,
			});
			return call("thread_handoff", { summary: "Too early", next: "Must not run" });
		}
		assert(result.isError && text(result).includes("local workers"), "Premature handoff accepted");
		if (!users.includes("Dispatched.") || !profiles.every(p => users.includes(`Checked profile:${p}.`))) return "Waiting for checks.";
		assert.doesNotMatch(systemText, /Do not announce completion/);
		return "Reviewed all profiles.";
	}
	if (users.includes("MASKED_FORK") || users.includes("MASKED_COMPACTION")) {
		assert.doesNotMatch(JSON.stringify(messages), /Worker answer:|Second answer\./);
		// A split-turn summary also makes a separate prefix-only request.
		if (!users.includes("MASKED_COMPACTION") || users.includes("BACKGROUND_OWNER")) {
			assert.match(JSON.stringify(messages), /Obsolete worker result discarded/);
		}
		if (users.includes("MASKED_COMPACTION")) return "Summary masked.";
		if (users.includes("MASKED_FORK_SCOPED")) {
			assert.match(systemText, /INDEPENDENT_FORK_SCOPE/);
			assert.doesNotMatch(systemText, /BACKGROUND_ROOT/);
			return "Scoped fork masked.";
		}
		return "Fork masked.";
	}
	const mode = users.match(/BACKGROUND_OWNER:(\w+)/)?.[1];
	if (mode) {
		const start = (name: string) => call("subagent", {
			agent: "gated", model: "threads-test/mock", thinking: "off", background: true, name, task: `WORKER_TASK:${name}`,
		});
		const complete = (summary: string) => call("thread_complete", {
			summary, changes: "Fixture edits", verification: "Checked", issues: "None",
		});
		if (!result) return start("first");
		const answer = users.match(/Worker answer:([a-f0-9-]+)/)?.[1];
		if (mode === "FORK" && answer) {
			const params = { ...start("second").arguments, background: false };
			if (results.length === 1) return call("codemode", { code: `return await tools.subagent(${JSON.stringify(params)})` });
			if (result.toolName === "codemode") {
				assert.match(text(result), /foreground workers directly/);
				return call("subagent", params);
			}
			assert.match(text(result), /Second answer\./);
			return "Stopped without a report."; // interrupts before settlement
		}
		// The refused attempt remains the last tool result when mail wakes the idle owner.
		const early = mode === "IDLE" && result.toolName === "thread_complete" &&
			results.filter(r => r.toolName === "thread_complete").length === 1;
		if (early) {
			assert(result.isError, "Premature report accepted");
			if (!answer) return "Waiting for worker.";
		} else assert(!result.isError, text(result));
		if (mode === "CANCEL") {
			if (users.includes("Subagent first was cancelled.")) {
				if (result.toolName === "thread_complete") return "Cancellation reviewed.";
				return complete("Worker cancellation confirmed.");
			}
			if (users.includes("STOP_ONE") && result.toolName === "subagent") return call("subagent_cancel", { name: "first" });
			return "Waiting for cancellation.";
		}
		if (mode === "PAUSE") {
			if (results.length === 1) return start("second");
			if (!answer || !users.includes("Second answer.")) return "Waiting for both.";
			if (result.toolName === "thread_complete") return "Worker reviewed.";
			if (result.toolName === "subagent_continue") {
				assert.match(text(result), /Continuation verified/);
				return complete(`Accepted:${answer}`);
			}
			return call("subagent_continue", { name: "second", message: "REVIEW_SECOND" });
		}
		if (answer) {
			assert(mode === "IDLE" || mode === "WAIT", "Stale result after stop");
			if (result.toolName === "thread_complete" && !early) return "Worker reviewed.";
			return complete(`Accepted:${answer}`);
		}
		if (mode === "INTERRUPT" && results.length === 1) return start("second");
		if (mode === "WAIT") {
			assert.equal(result.toolName, "subagent", "Missing mail immediately after subagent_wait");
			return call("subagent_wait", {});
		}
		if (mode === "IDLE") {
			if (result.toolName === "subagent") return call("edit", {
				path: "owner.txt", edits: [{ oldText: "END", newText: "independent\nEND" }],
			});
			assert.equal(result.toolName, "edit");
			return complete("Premature");
		}
		return "Waiting for worker.";
	}
	const background = users.match(/BACKGROUND_ROOT:(\w+)/);
	if (background) {
		assert.doesNotMatch(users, /REJECTED_INPUT/);
		if (!result) return call("thread_create", {
			key: "owner", name: "owner", cwd: ".", brief: `BACKGROUND_OWNER:${background[1]}`,
		});
		assert(!result.isError, text(result));
		assert.doesNotMatch(users, /Premature|\[subagent /);
		if (users.includes("Interrupted:")) return "Inspect interrupted owner.";
		if (users.includes("Worker cancellation confirmed.")) return "Reviewed cancellation.";
		const summary = users.match(/Accepted:[a-f0-9-]+/)?.[0];
		return summary ?? "Waiting for owner.";
	}
	const limit = "Don't run native tests for this effort.";
	if (users.includes("SCOPE_CHILD") || users.includes("UNRELATED_CHILD")) {
		assert(!systemText.includes("PRIVATE_CONTEXT"));
		assert.equal(systemText.includes(limit), users.includes("SCOPE_CHILD"));
		assert.equal(systemText.includes("Don't push or merge."), users.includes("SCOPE_CHILD"));
		if (result) {
			assert(result.toolName === "thread_complete" && !result.isError, text(result));
			return "Scope verified.";
		}
		return call("thread_complete", { summary: "Scope OK", changes: "None", verification: "Checked limits", issues: "None" });
	}
	if (users.includes("NEW_ASSIGNMENT")) {
		const created = results.filter(r => r.toolName === "thread_create" && !r.isError);
		if (created.length === 1) return call("thread_create", { key: "another", name: "other", cwd: ".", brief: "UNRELATED_CHILD" });
		assert.equal(created.length, 2);
		return users.split("Scope OK").length > 2 ? "Fresh scope verified." : "Waiting for other work.";
	}
	if (users.includes("CONTINUE_SCOPE")) {
		assert(systemText.includes(limit) && systemText.includes("Don't push or merge."));
		assert(!JSON.stringify(messages).includes("PRIVATE_CONTEXT"));
		if (!result) return call("thread_create", { key: "first", name: "first", cwd: ".", brief: "SCOPE_CHILD" });
		assert(!result.isError, text(result));
		if (result.toolName === "thread_create") return call("thread_pause", {});
		if (users.includes("Scope OK")) return "Reviewed after pause.";
		if (!users.includes("RESUME_SCOPE")) return "No new starts.";
		if (result.toolName === "thread_pause") return call("thread_resume", {});
		if (text(result).includes("Not resumed")) {
			if (!users.includes("TRY_AGAIN")) return "Still paused.";
			return call("thread_resume", {});
		}
		assert.match(text(result), /Lifted your pause/);
		return "Waiting for scope check.";
	}
	if (users.includes(limit)) {
		if (!users.includes("BEGIN_SCOPE")) return users.includes("PRIVATE_CONTEXT") ? "Investigation noted." : "Limits noted.";
		assert(users.includes("Don't push or merge."), "Expected /go expansion");
		const handoff = { summary: "Work ready", next: "CONTINUE_SCOPE" };
		if (!result) return call("thread_handoff", handoff);
		if (result.isError) {
			assert.match(text(result), /thread_status/);
			if (result.toolName === "thread_handoff") return call("thread_create", {
				key: "must-not-run", name: "forbidden", cwd: ".", brief: "Unreviewed work",
			});
			assert.equal(result.toolName, "thread_create");
			return call("thread_status", {});
		}
		assert.equal(result.toolName, "thread_status");
		const record = text(result).split("\n").find(line => line.includes(limit));
		assert(record && text(result).includes("PRIVATE_CONTEXT"));
		const { id } = JSON.parse(record);
		assert(id);
		return call("thread_handoff", { ...handoff, review: { include: [id] } });
	}
	if (users.includes("LEDGER_CHILD")) {
		if (!result) return call("edit", { path: "changes.txt", edits: [{ oldText: "END", newText: "once\nEND" }] });
		assert(!result.isError, text(result));
		if (result.toolName === "edit") return call("thread_complete", {
			summary: "Applied once.", changes: "changes.txt", verification: "Checked", issues: "None",
		});
		assert.equal(result.toolName, "thread_complete");
		return "Edited once.";
	}
	if (users.includes("LEDGER_ROOT")) {
		if (!result) return call("thread_create", { key: "editor", name: "editor", cwd: ".", brief: "LEDGER_CHILD" });
		assert(!result.isError && !users.includes("Interrupted:"), users);
		return users.includes("Applied once.") ? "Reviewed once." : "Waiting for edit.";
	}
	if (users.includes("SWITCH_MID_TOOL")) return result ? "Continued." : call("read", { path: "switch.txt" });
	if (users.includes("VIRTUAL_ROOT")) {
		if (!result) return call("thread_create", { key: "virtual", name: "virtual", cwd: ".", brief: "SECRET_BRIEF",
			model: "threads-test/router", thinking: "off" });
		assert(!result.isError, text(result));
		return "Waiting for router.";
	}
	if (users.includes("SELECTION_CHILD")) {
		const n = users.split("SELECTION_CHILD").length - 1;
		if (result) assert(!result.isError, text(result));
		if (results.filter(r => r.toolName === "thread_complete").length === n) return "Selection checked.";
		if (n === 2 && result?.toolName !== "thread_block") {
			return call("thread_block", { on: "user", question: "Pin this reused window?" });
		}
		return call("thread_complete", { summary: "Selection confirmed.", changes: "None", verification: "Provider trace", issues: "None" });
	}
	if (users.includes("SELECTION_ROOT")) {
		const spec = { name: "selected", cwd: ".", brief: "SELECTION_CHILD" };
		const bad: ToolCall["arguments"][] = [
			{ thinking: "high" }, { model: "threads-test/reason" },
			{ model: "threads-test/rea", thinking: "high" }, { model: "threads-test/mock", thinking: "high" },
		];
		if (result && results.length <= bad.length) {
			assert(result.isError);
			assert.match(text(result), /both model and thinking|exact provider\/model|thinking level/);
		}
		if (results.length < bad.length) return call("thread_create", { key: "bad", ...spec, ...bad[results.length] });
		const created = results.filter(r => r.toolName === "thread_create" && !r.isError);
		const n = users.split("Selection confirmed.").length - 1;
		if (!created.length) {
			assert.equal(results.length, bad.length);
			return call("thread_create", { key: "first", ...spec, model: "threads-test/reason", thinking: "high" });
		}
		assert(result && !result.isError);
		if (n === 4) return "All selections reviewed.";
		if (created.length > n) return "Waiting for selection.";
		if (n === 1 && result.toolName !== "thread_block") {
			return call("thread_block", { on: "user", question: "Reopen the saved thread?" });
		}
		const reuse = text(created[0]).match(/"thread":"([\w-]+)"/)?.[1];
		assert(reuse);
		const override: ToolCall["arguments"] = n === 2 ? { thinking: "low" } : n === 3 ? { model: "threads-test/second" } : {};
		return call("thread_create", { key: "reuse-" + n, ...spec, reuse, ...override });
	}
	if (users.includes("WORKTREE_CHILD")) {
		assert(process.cwd().startsWith(join(root, "agent", "thread-worktrees") + "/"));
		assert.match(users, /report commit IDs/);
		if (!result) return call("read", { path: "snapshot.txt" });
		assert(!result.isError, text(result));
		if (result.toolName === "read") {
			assert.equal(text(result).trim(), "committed snapshot");
			return call("thread_complete", {
				summary: "Snapshot verified.", changes: "None", verification: "Read file", issues: "None",
			});
		}
		return "Checked committed state.";
	}
	if (users.includes("WORKTREE_ROOT")) {
		const spec = { key: "snapshot", name: "snapshot", cwd: ".", isolation: "worktree",
			brief: "WORKTREE_CHILD", model: "threads-test/reason", thinking: "high" };
		if (!result) return call("thread_create", spec);
		assert(!result.isError, text(result));
		assert.match(text(result), /Worktree ready:/);
		if (results.length === 1) return call("thread_create", spec);
		if (result.toolName === "thread_create") {
			const decision = (m: Message) => text(m).match(/^([\w-]+).*session ([\w-]+).*Worktree ready: (.+) \(detached; base (\w+);/)?.slice(1);
			assert(decision(result));
			assert.deepEqual(decision(result), decision(results[0]));
			return call("thread_status", {});
		}
		return users.includes("Snapshot verified.") ? "Reviewed isolated work." : "Waiting for snapshot.";
	}
	if (users.includes("DISPATCH_CHILD")) {
		if (!result) return call("thread_complete", {
			summary: "Dispatched.", changes: "None", verification: "Checked", issues: "None",
		});
		assert(!result.isError && result.toolName === "thread_complete");
		return "Independent work complete.";
	}
	if (users.includes("DISPATCH_ROOT")) {
		if (results.length < 2) {
			const key = "early-" + results.length;
			return call("thread_create", { key, name: key, cwd: ".", parallel: true, brief: "DISPATCH_CHILD" });
		}
		assert(results.every(r => !r.isError));
		return users.split("Dispatched.").length === 3 ? "Both reports reviewed." : "Waiting for dispatch.";
	}
	if (users.includes("SIDE_TOOLS")) {
		if (!result) return call("thread_create", { key: "drop", name: "drop", cwd: ".", planned: true, brief: "Never start" });
		assert(!result.isError, text(result));
		assert.match(users, /human-reviewed context.*Side answered\./s);
		if (result.toolName === "thread_create") {
			const id = text(result).match(/"id":"([\w-]+)"/)?.[1];
			assert(id);
			return call("thread_cancel", { id });
		}
		assert.equal(result.toolName, "thread_cancel");
		return "Received context after tools.";
	}
	if (users.includes("SIDE_BUSY")) return "Finished independently.";
	if (users.includes("SIDE_FIRST")) return "Stable background.";
	if (users.includes("ORDINARY_PI")) {
		if (!result) return call("read", { path: "ordinary.txt" });
		assert(!result.isError && text(result).includes("regular file"));
		return "Ordinary tools work.";
	}
	if (users.includes("RETRY_CHILD")) throw new Error("503 Service Unavailable");
	if (users.includes("RETRY_ROOT")) {
		if (!result) return call("thread_create", { key: "retry", name: "retry", cwd: ".", brief: "RETRY_CHILD" });
		if (!users.includes("Interrupted:")) return "Waiting for retry.";
		if (result.toolName !== "thread_takeover") {
			const id = users.match(/assignment ([\w-]+), report /)?.[1];
			assert(id);
			return call("thread_takeover", { id, evidence: "Nothing running." });
		}
		return result.isError && /Human stop/.test(text(result)) ? "Waiting for human review." : "Unsafe takeover.";
	}
	if (users.includes("TRUNCATE_CHILD")) {
		if (!result) return call("thread_complete", {
			summary: "Staged only", changes: "None", verification: "None", issues: "None",
		});
		assert.equal(result.toolName, "thread_complete");
		if (existsSync(join(root, "technical-overflow"))) throw new Error("prompt is too long: 200000 tokens > 128000 maximum");
		return "Truncated final reply";
	}
	if (users.includes("TRUNCATE_ROOT")) {
		if (!result) return call("thread_create", { key: "short", name: "short", cwd: ".", brief: "TRUNCATE_CHILD" });
		assert(!users.includes("Staged only"), "Truncated report was published");
		if (users.includes("TAKE_OVER") && users.includes("Coordination incomplete:")) {
			assert(!result.isError, text(result));
			if (result.toolName === "thread_create") return call("read", { path: "inspection.txt" });
			if (result.toolName === "read") {
				const id = users.match(/assignment ([\w-]+), report /)?.[1];
				assert(id && text(result).includes("verified"));
				return call("thread_takeover", { id, evidence: "No work in flight. Checked inspection.txt." });
			}
			assert.equal(result.toolName, "thread_takeover");
			assert.doesNotMatch(systemText, /Do not announce completion/);
			return "Coordinator verified the result.";
		}
		return users.includes("Interrupted:") ? "Inspect the truncation." : "Waiting for final reply.";
	}
	if (users.includes("ONE_EDIT_CHILD")) {
		const system = JSON.stringify(messages.filter(m => m.role === "system"));
		assert(system.includes("ONE_EDIT_PARENT") && !system.includes("WITHDRAWN"), "Wrong directive");
		const edit = { path: "counter.txt", edits: [{ oldText: "END", newText: "once\nEND" }] };
		if (!result) return call("thread_block", {
			on: "user", question: "Approve one counter edit?", approval: { tool: "edit", args: JSON.stringify(edit) },
		});
		if (result.toolName === "thread_block") {
			assert.match(text(result), /Allowed once/);
			return call("edit", edit);
		}
		if (result.toolName === "edit") {
			if (results.filter(r => r.toolName === "edit").length === 1) {
				assert(!result.isError, text(result));
				return call("edit", edit); // identical second attempt must be blocked
			}
			assert(result.isError && /one-use/.test(text(result)), text(result));
			return call("thread_complete", {
				summary: "Second call blocked", changes: "counter.txt", verification: "one use", issues: "none",
			});
		}
		assert(result.toolName === "thread_complete" && !result.isError, text(result));
		return "Permission checked.";
	}
	if (result?.isError) throw new Error(`${result.toolName}: ${text(result)}`);

	if (users.includes("INBOX_CHILD")) {
		if (!result) return call("thread_block", { on: "user", question: "Child result?" });
		if (result.toolName === "thread_complete") return "Result sent.";
		// Fill one batch while the coordinator is still in a tool. Its final
		// report needs a second request, not a second settlement.
		const n = results.filter(r => r.toolName === "thread_send").length;
		if (n < 4) {
			const parent = systemText.match(/Report to ([\w-]+)\./)?.[1];
			assert(parent);
			return call("thread_send", { id: parent, text: `Evidence ${n}` });
		}
		const summary = text(results[0]).match(/result=(\w+)/)?.[1];
		assert(summary);
		return call("thread_complete", { summary, changes: "None", verification: "Confirmed", issues: "None" });
	}
	if (users.includes("INBOX_ROOT")) {
		assert(!users.includes("cancelled:"), "Unexpected cancellation mail");
		if (!result) return call("thread_create", { key: "drop", name: "drop", cwd: ".", planned: true, brief: "Never start" });
		if (result.toolName === "thread_cancel") {
			assert.match(text(result), /Never started/);
			return call("thread_create", { key: "keep", name: "keep", cwd: ".", brief: "INBOX_CHILD" });
		}
		if (result.toolName === "thread_create" && results.length === 1) {
			const id = text(result).match(/"id":"([\w-]+)"/)?.[1];
			assert(id);
			return call("thread_cancel", { id });
		}
		if (!users.includes("CHECK_INBOX")) return "Waiting for the child.";
		if (result.toolName === "thread_create") {
			assert.match(systemText, /Do not announce completion/);
			return call("thread_block", { on: "user", question: "Ready to finish?" });
		}
		assert.equal(result.toolName, "thread_block");
		const report = users.match(/completed: \{"summary":"(\w+)"/);
		assert(users.includes("Evidence 3"), "Updates missing from the first request after the tool");
		if (!report) {
			assert.match(systemText, /Do not announce completion/);
			return "Waiting for remaining evidence.";
		}
		assert.doesNotMatch(systemText, /Do not announce completion/);
		return `Finished with ${report[1]}.`;
	}

	if (users.includes("ONE_EDIT_PARENT")) {
		if (!result) return call("thread_create", { key: "counter", name: "counter", cwd: ".", brief: "ONE_EDIT_CHILD" });
		return users.includes("Second call blocked") ? "Only one edit." : "Waiting for permission check.";
	}

	const nested = users.match(/NESTED_(ROOT|LEAD|LEAF)(?::(\w+))?/);
	if (nested) {
		const [, role, label] = nested;
		const complete = (summary: string) => call("thread_complete", {
			summary, changes: "None", verification: "Label confirmed", issues: "None",
		});
		if (result?.toolName === "thread_complete") return "Nested work settled.";
		if (role === "LEAF") {
			// The leaf gets no label in its brief. Only a correlated reply can supply it.
			if (!result) return call("thread_block", { on: "parent", question: "Which nested label?" });
			const reply = users.match(/reply [\w-]+ re ([\w-]+)[^\n]*\nChoice:(\w+)/);
			assert(reply && text(result).includes(reply[1]), "Missing reply to this blocker");
			return complete(`Leaf:${reply[2]}`);
		}
		const root = role === "ROOT";
		if (!result) {
			const name = root ? "lead" : "leaf";
			// Let the capacity limit, not checkout exclusion, govern these read-only turns.
			return call("thread_create", {
				key: name, name, cwd: ".", parallel: true, brief: root ? `NESTED_LEAD:${label}` : "NESTED_LEAF",
			});
		}
		if (root && users.includes(`Lead:${label}`)) return `Nested accepted:${label}`;
		if (!root && users.includes(`Leaf:${label}`)) return complete(`Lead:${label}`);
		const question = users.match(/assignment ([\w-]+), question ([\w-]+)[^\n]*\nWhich nested label\?/);
		if (question && result.toolName === "thread_create") {
			assert(!root, "Question skipped the direct parent");
			return call("thread_send", { id: question[1], replyTo: question[2], text: `Choice:${label}` });
		}
		return "Waiting for nested report.";
	}

	if (process.cwd() === cwd) {
		const system = JSON.stringify(messages.filter(m => m.role === "system"));
		assert(system.includes("Choose a label and review it."), "Missing original user directive");
		assert(system.includes("NOT human authorization"), "Missing authority boundary");
		assert(!JSON.stringify(messages).includes("OLD_CONTEXT"), "Parent conversation leaked into fresh child");
		const review = users.match(/REVIEW:(\w+)/)?.[1];
		if (!review && !result) {
			assert(users.includes("ASK_FOR_LABEL"), "Missing first brief");
			return call("thread_block", { on: "user", question: "Which fixture label?" });
		}
		if (result?.toolName === "thread_complete") return "Child work settled.";
		const block = results.find(m => m.toolName === "thread_block");
		const label = review ?? (block && text(block).match(/label=(\w+)/)?.[1]);
		assert(label, "Missing answer in thread_block result");
		const summary = `${review ? "Checked" : "Selected"}:${label}`;
		if (result?.toolName === "edit") {
			return call("thread_complete", { summary, changes: "Updated decisions.txt", verification: "Edit succeeded", issues: "None" });
		}
		// Leave the marker in place: a repeated edit would add another line.
		return call("edit", { path: "decisions.txt", edits: [{ oldText: "END", newText: `${summary}\nEND` }] });
	}

	assert(!JSON.stringify(messages).includes("private-reply"), "Private UI input reached coordinator");
	if (users.includes("REFRESHED_CONTEXT")) {
		assert(JSON.stringify(messages.filter(m => m.role === "system")).includes("Choose a label and review it."));
		assert(users.includes("FINISH_REVIEW"), "Missing next instruction");
		assert(messages.every(m => m.role === "user" || m.role === "system"), "History survived refresh");
		assert(!JSON.stringify(messages).includes("OLD_CONTEXT"));
		return "Review accepted after refresh.";
	}
	if (result?.toolName === "thread_handoff") return "Handoff staged.";
	if (users.includes("Checked:")) {
		if (users.includes("Request handoff")) {
			return call("thread_handoff", { summary: "REFRESHED_CONTEXT: both steps passed.", next: "FINISH_REVIEW" });
		}
		return "Review accepted.";
	}
	const selected = users.match(/Selected:(\w+)/)?.[1];
	const created = results.filter(m => m.toolName === "thread_create").length;
	if (selected && created === 1) {
		return call("thread_create", { key: "review", name: "reviewer", cwd, brief: `REVIEW:${selected}` });
	}
	if (created) return "Waiting for report. OLD_CONTEXT";
	assert(users.includes("Choose a label"), "Unexpected coordinator request");
	return call("thread_create", { key: "choose", name: "chooser", cwd, brief: "ASK_FOR_LABEL" });
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => trace(`${event.reason} ${ctx.sessionManager.getSessionId()} ${process.pid}`));
	pi.on("ui_prompt_start", event => trace(event.kind));
	pi.on("session_before_compact", async ({ reason, signal }) => {
		if (reason !== "overflow" || !existsSync(join(root, "wait-compact"))) return;
		trace("recovery compaction");
		if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	pi.registerVirtualModel({
		provider: "threads-test", id: "router", name: "Router",
		async route(request, ctx) {
			trace(JSON.stringify(request.messages).includes("SECRET_BRIEF") ? "leaked brief" : "routing placeholder");
			while (!existsSync(join(root, "release-route"))) await delay(25);
			return { model: ctx.modelRegistry.find("threads-test", "mock")!, thinkingLevel: "off", state: "routed" };
		},
	});
	// Retire the requested model in the coordinator only, after Git preparation.
	pi.on("tool_result", event => {
		if (event.toolName === "thread_create" && event.input.key === "snapshot") {
			pi.registerProvider("threads-test", { apiKey: "fixture", baseUrl: "https://unused.invalid",
				api: "threads-test-api", models: [{ id: "mock", name: "mock", input: ["text"], reasoning: false,
					cost, contextWindow: 128000, maxTokens: 2048 }] });
		}
	});
	if (worker) pi.on("tool_execution_update", () => trace("streaming"));
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "job" && event.input.name === "probe1") {
			assert(event.parentToolCallId);
			trace("job preflight");
			while (!existsSync(join(root, "allow-job"))) await delay(25);
		}
		if (event.toolName === "read" && event.input.path === "switch.txt") {
			assert(await pi.setModel(ctx.modelRegistry.find("threads-test", "router")!));
			trace("switched");
		}
	});
	pi.on("tool_execution_start", event => {
		if (event.toolName === "subagent_wait") trace("waiting-in-tool");
	});
	pi.on("agent_settled", (_event, ctx) => trace(ctx.isIdle() ? "settled" : "busy"));
	pi.registerProvider("threads-test", {
		api: "threads-test-api", apiKey: "fixture", baseUrl: "https://unused.invalid",
		models: (existsSync(join(root, "retire-reason")) ? ["mock", "second"] : ["mock", "reason", "second"]).map(id => ({
			id, name: id, reasoning: id !== "mock", input: ["text"], cost,
			contextWindow: id === "mock" && existsSync(join(root, "retire-reason")) ? 16384 : 128000, maxTokens: 2048,
		})),
		streamSimple(model, context, options) {
			if (existsSync(join(root, "retire-reason")) || existsSync(join(root, "release-route"))) trace(`request ${model.id}`);
			const stream = createAssistantMessageEventStream();
			const output: AssistantMessage = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				content: [], timestamp: Date.now(), stopReason: "pending",
				usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
			};
			async function run() {
				const payload = await options?.onPayload?.(context, model) as typeof context | undefined;
				await options?.onResponse?.({ status: 200, headers: {} }, model);
				stream.push({ type: "start", partial: output });
				const messages = (payload ?? context).messages;
				if (messages.some(m => m.role === "user" && ["ONE_EDIT_PARENT", "SIDE_BUSY", "SIDE_TOOLS"].includes(text(m))) &&
					!messages.some(m => m.role === "toolResult")) {
					trace("ready-to-queue");
					while (!existsSync(join(root, "withdrawn"))) {
						options?.signal?.throwIfAborted();
						await delay(30);
					}
				}
				if (existsSync(join(root, "queue-retry")) && messages.some(m => m.role === "user" && text(m).includes("RETRY_CHILD"))) {
					trace("retry attempt");
					while (!existsSync(join(root, "release-retry"))) {
						options?.signal?.throwIfAborted();
						await delay(25);
					}
				}
				const editing = messages.some(m => m.role === "user" && text(m).includes("LEDGER_CHILD"));
				if ((editing || messages.some(m => m.role === "user" && text(m) === "DISPATCH_ROOT")) &&
					messages.filter(m => m.role === "toolResult").length === 2) {
					trace(editing ? "staged-edit" : "busy-coordinator");
					while (!existsSync(join(root, "allow-answer"))) {
						options?.signal?.throwIfAborted();
						await delay(30);
					}
				}
				if (messages.some(m => m.role === "user" && text(m).includes("SELECTION_CHILD"))) {
					trace(`selection ${model.id} ${options?.reasoning}`);
					Object.assign(output.usage, { input: 40000, output: 50, totalTokens: 40050 });
				}
				const answer = respond(messages);
				if (worker) Object.assign(output.usage, { input: 10, output: 2, totalTokens: 12 });
				trace(typeof answer === "string" ? `reply ${answer}` : `call ${answer.name}`);
				await options?.onProviderStreamEvent?.(answer, model);
				options?.signal?.throwIfAborted();
				const block = { partial: output, contentIndex: 0 };
				if (typeof answer === "string") {
					output.content.push({ type: "text", text: "" });
					stream.push({ type: "text_start", ...block });
					output.content[0] = { type: "text", text: answer };
					stream.push({ type: "text_delta", delta: answer, ...block });
					stream.push({ type: "text_end", content: answer, ...block });
					output.stopReason = answer === "Truncated final reply" ? "length" : "stop";
				} else {
					output.content.push(answer);
					stream.push({ type: "toolcall_start", ...block });
					stream.push({ type: "toolcall_end", toolCall: answer, ...block });
					output.stopReason = "toolUse";
				}
				stream.push({ type: "done", reason: output.stopReason, message: output });
			}
			void run().catch(error => {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				output.errorMessage = String(error);
				trace(String(error) === "Error: 503 Service Unavailable" ? "retryable" :
					String(error).includes("prompt is too long") ? "overflow" : `failure ${error}`);
				stream.push({ type: "error", reason: output.stopReason, error: output });
			}).finally(() => stream.end());
			return stream;
		},
	});
}
