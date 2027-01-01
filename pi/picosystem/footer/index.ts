import { type ExtensionAPI, readStoredCredential, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { CodexFooter } from "../harness/settings.ts";
import { type DiffStats, watchDiff } from "./diff.ts";
import { formatReset, nativeUsage, type UsageLimit, type UsageLimits, watchCodexUsage } from "./usage.ts";

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatContext(theme: Theme, window: number | undefined, tokens?: number | null,
	percent = window && tokens != null ? 100 * tokens / window : null): string {
	if (window == null && tokens == null) return "";
	const used = tokens == null ? "?" : formatTokens(tokens);
	const size = window == null ? "?" : formatTokens(window);
	const meter = theme.fg("muted", `[${used}/${size}]`);
	return window == null ? meter : theme.fg("thinkingLow", `${percent?.toFixed(0) ?? "?"}%`) + " " + meter;
}

function displayPath(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	return home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
}

function padBetween(left: string, right: string, width: number): string {
	const leftWidth = visibleWidth(left);
	const rightWidth = visibleWidth(right);

	if (leftWidth + rightWidth >= width) {
		const availableForRight = Math.max(0, width - leftWidth - 1);
		const truncatedRight = availableForRight > 0 ? truncateToWidth(right, availableForRight, "") : "";
		return truncateToWidth(`${left} ${truncatedRight}`, width, "");
	}

	return `${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`;
}

function formatDiff(stats: DiffStats | undefined, theme: Theme): string {
	if (!stats) return "";
	const { files, added, removed } = stats;
	return [
		theme.fg("toolDiffAdded", `+${added}`),
		theme.fg("toolDiffRemoved", `−${removed}`),
		theme.fg("muted", `${files} ${files === 1 ? "file" : "files"}`),
	].join(" ");
}

function formatUsageLimit(limit: UsageLimit | undefined, theme: Theme): string | undefined {
	if (!limit || limit.reset.getTime() <= Date.now()) return undefined;
	return theme.fg("thinkingLow", `${limit.percentUsed.toFixed(0)}%`)
		+ theme.fg("muted", ` [󰜉 ${formatReset(limit)}]`);
}

export default function (pi: ExtensionAPI) {
	// Subscribe before session_start so restoration works in either package order.
	let codex: CodexFooter | undefined;
	let limits: UsageLimits = {};
	let redraw: (() => void) | undefined;
	const offCodex = pi.events.on("harness:codex", data => {
		codex = data as CodexFooter | undefined;
		limits = nativeUsage(codex?.limits);
		redraw?.();
	});
	pi.on("session_shutdown", offCodex);
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const render = () => tui.requestRender();
			redraw = render;
			let usage: UsageLimits = {};
			let stopUsage: (() => void) | undefined;
			function syncProvider() {
				if (ctx.model?.provider === "openai-codex") {
					stopUsage ??= watchCodexUsage(pi, readStoredCredential, (limits) => {
						usage = limits;
						render();
					});
				} else {
					stopUsage?.();
					stopUsage = undefined;
					usage = {};
				}
				render();
			}
			syncProvider();
			let stats: DiffStats | undefined;
			const diff = watchDiff(ctx.sessionManager.getCwd(), (next) => {
				stats = next;
				render();
			});
			const unsubscribeBranch = footerData.onBranchChange(() => {
				diff.schedule();
				render();
			});
			const offTool = pi.on("tool_execution_end", diff.schedule);
			const offSettled = pi.on("agent_settled", diff.schedule);
			const offModel = pi.on("model_select", syncProvider);
			const offThinking = pi.on("thinking_level_select", render);
			const offName = pi.on("session_info_changed", render);
			const offShutdown = pi.on("session_shutdown", dispose);
			function dispose() {
				redraw = undefined;
				stopUsage?.();
				diff.dispose();
				unsubscribeBranch();
				offTool();
				offSettled();
				offModel();
				offThinking();
				offName();
				offShutdown();
			}

			return {
				dispose,
				invalidate() {},
				render(width: number): string[] {
					const model = ctx.model;
					const nativeCodex = model?.provider === "harness" && model.api === "pi-native-agent" && model.id === "codex";
					// Show the same meter, but never use Pi's synthetic window for Codex.
					const contextUsage = nativeCodex ? undefined : ctx.getContextUsage();
					const contextDisplay = nativeCodex
						? formatContext(theme, codex?.window, codex?.last)
						: formatContext(theme, contextUsage?.contextWindow ?? model?.contextWindow ?? 0,
							contextUsage?.tokens, contextUsage?.percent);

					let cwd = theme.fg("thinkingLow", displayPath(ctx.sessionManager.getCwd()));
					const branch = footerData.getGitBranch();
					if (branch) cwd += theme.fg("muted", ` (${branch})`);

					const sessionName = ctx.sessionManager.getSessionName();
					if (sessionName) cwd += theme.fg("muted", ` • ${sessionName}`);

					const thinkingLevel = model?.reasoning ? ctx.thinkingLevel : undefined;
					const modelName = model?.name || model?.id || "no-model";
					const modelLine = theme.fg("muted", nativeCodex ? codex?.identity ?? "? (CDX)"
						: `${modelName}${thinkingLevel ? ` · ${thinkingLevel}` : ""}`);
					const { primary, secondary } = nativeCodex ? limits : usage;
					const primaryUsage = formatUsageLimit(primary, theme);
					const secondaryUsage = formatUsageLimit(secondary, theme);
					const separator = theme.fg("thinkingLow", " | ");
					const session = ctx.sessionManager.getSessionFile() !== undefined
						? modelLine
						: `${theme.fg("warning", "⸸")} ${modelLine}`;

					const metrics = [contextDisplay, primaryUsage, secondaryUsage].filter(Boolean).join(separator);
					const extensions = new Map(footerData.getExtensionStatuses());
					const agents = [extensions.get("subagents"), extensions.get("threads")]
						.flatMap(status => status ? [theme.fg("muted", status)] : []).join(separator);
					extensions.delete("subagents");
					extensions.delete("threads");
					const statuses = [...extensions.values()]
						.map((text) => text.replace(/[\r\n\t ]+/g, " ").trim())
						.filter(Boolean).join(separator);
					const identity = session + (agents ? separator + agents : "")
						+ (statuses ? "   " + theme.fg("muted", statuses) : "");

					const contentWidth = Math.max(0, width - 1);
					return [
						` ${padBetween(identity, cwd, contentWidth)}`,
						` ${padBetween(metrics, formatDiff(stats, theme), contentWidth)}`,
					].map((line) => truncateToWidth(line, width));
				},
			};
		});
	});
}
