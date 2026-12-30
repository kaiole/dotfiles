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
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function trace(event: string) {
	appendFileSync(join(root, "events"), `${process.env.TMUX_PANE} ${event}\n`);
}

function text({ content }: Message) {
	return typeof content === "string" ? content : content.filter(c => c.type === "text").map(c => c.text).join("\n");
}

function respond(messages: Message[]): ToolCall | string {
	function call(name: string, args: ToolCall["arguments"]): ToolCall {
		assert(getCurrentTools(messages).some(tool => tool.name === name), `Missing tool: ${name}`);
		return { type: "toolCall", id: randomUUID(), name, arguments: args };
	}
	const users = messages.filter(m => m.role === "user").map(text).join("\n");
	const results = messages.filter(m => m.role === "toolResult");
	const result = results.at(-1);
	const systemText = JSON.stringify(messages.filter(m => m.role === "system"));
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
	if (users.includes("ORDINARY_PI")) {
		if (!result) return call("read", { path: "ordinary.txt" });
		assert(!result.isError && text(result).includes("regular file"));
		return "Ordinary tools work.";
	}
	if (users.includes("TRUNCATE_CHILD")) {
		if (!result) return call("thread_complete", {
			summary: "Staged only", changes: "None", verification: "None", issues: "None",
		});
		assert.equal(result.toolName, "thread_complete");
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
	pi.on("agent_settled", (_event, ctx) => trace(ctx.isIdle() ? "settled" : "busy"));
	pi.registerProvider("threads-test", {
		api: "threads-test-api", apiKey: "fixture", baseUrl: "https://unused.invalid",
		models: [{ id: "mock", name: "mock", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 2048 }],
		streamSimple(model, context, options) {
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
				if (messages.some(m => m.role === "user" && text(m) === "ONE_EDIT_PARENT") &&
					!messages.some(m => m.role === "toolResult")) {
					trace("ready-to-queue");
					while (!existsSync(join(root, "withdrawn"))) {
						options?.signal?.throwIfAborted();
						await delay(30);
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
				const answer = respond(messages);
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
				trace(`failure ${error}`);
				stream.push({ type: "error", reason: output.stopReason, error: output });
			}).finally(() => stream.end());
			return stream;
		},
	});
}
