import { type ExtensionAPI, readStoredCredential, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type DiffStats, watchDiff } from "./diff.ts";
import { formatReset, type UsageLimit, type UsageLimits, watchCodexUsage } from "./usage.ts";

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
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
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const render = () => tui.requestRender();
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
					const contextUsage = ctx.getContextUsage();
					const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const contextPercent = contextUsage?.percent == null ? "?" : contextUsage.percent.toFixed(0);
					const usedTokens = contextUsage?.tokens == null ? "?" : formatTokens(contextUsage.tokens);
					const contextDisplay = theme.fg("thinkingLow", `${contextPercent}%`)
						+ theme.fg("muted", ` [${usedTokens}/${formatTokens(contextWindow)}]`);

					let cwd = theme.fg("thinkingLow", displayPath(ctx.sessionManager.getCwd()));
					const branch = footerData.getGitBranch();
					if (branch) cwd += theme.fg("muted", ` (${branch})`);

					const sessionName = ctx.sessionManager.getSessionName();
					if (sessionName) cwd += theme.fg("muted", ` • ${sessionName}`);

					const model = ctx.model;
					const thinkingLevel = model?.reasoning ? ctx.thinkingLevel : undefined;
					const modelName = model?.name || model?.id || "no-model";
					const modelLine = theme.fg("muted", `${modelName}${thinkingLevel ? ` · ${thinkingLevel}` : ""}`);
					const primaryUsage = formatUsageLimit(usage.primary, theme);
					const secondaryUsage = formatUsageLimit(usage.secondary, theme);
					const separator = theme.fg("thinkingLow", " | ");
					const session = ctx.sessionManager.getSessionFile() !== undefined
						? modelLine
						: `${theme.fg("warning", "⸸")} ${modelLine}`;

					const extensions = new Map(footerData.getExtensionStatuses());
					// The native CLI has its own context; Pi's synthetic window isn't a limit on it.
					const nativeCodex = model?.provider === "harness" && model.id === "codex";
					const metrics = nativeCodex
						? theme.fg("muted", extensions.get("harness.codex") ?? "")
						: [contextDisplay, primaryUsage, secondaryUsage].filter(Boolean).join(separator);
					extensions.delete("harness.codex");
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
