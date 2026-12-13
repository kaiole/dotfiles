import { type ExtensionAPI, readStoredCredential, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type UsageLimit, type UsageLimits, watchCodexUsage } from "./usage.ts";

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

function formatTime(date: Date): string {
	const hours = date.getHours();
	const hour12 = hours % 12 || 12;
	const suffix = hours < 12 ? "am" : "pm";
	return `${hour12}:${date.getMinutes().toString().padStart(2, "0")}${suffix}`;
}

function formatReset(date: Date, preferDate: boolean): string {
	const now = new Date();
	const sameDay = date.toDateString() === now.toDateString();
	return preferDate && !sameDay
		? `${(date.getMonth() + 1).toString().padStart(2, "0")}/${date.getDate().toString().padStart(2, "0")}`
		: formatTime(date);
}

function formatUsageLimit(limit: UsageLimit | undefined, theme: Theme, preferDate = false): string | undefined {
	if (!limit || limit.reset.getTime() <= Date.now()) return undefined;
	return theme.fg("thinkingLow", `${limit.percentUsed.toFixed(0)}%`)
		+ theme.fg("muted", ` [󰜉 ${formatReset(limit.reset, preferDate)}]`);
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
			const unsubscribeBranch = footerData.onBranchChange(render);
			const offModel = pi.on("model_select", syncProvider);
			const offThinking = pi.on("thinking_level_select", render);
			const offName = pi.on("session_info_changed", render);
			const offShutdown = pi.on("session_shutdown", dispose);
			function dispose() {
				stopUsage?.();
				unsubscribeBranch();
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
					const modelLine = theme.fg("muted", `${model?.id ?? "no-model"}${thinkingLevel ? ` • ${thinkingLevel}` : ""}`);
					const fiveHourUsage = formatUsageLimit(usage.primary, theme);
					const weeklyUsage = formatUsageLimit(usage.secondary, theme, true);
					const styledUsageAndModel = [modelLine, contextDisplay, fiveHourUsage, weeklyUsage]
						.filter(Boolean).join(theme.fg("thinkingLow", " | "));
					const sessionAndUsage = ctx.sessionManager.getSessionFile() !== undefined
						? styledUsageAndModel
						: `${theme.fg("warning", "⸸")} ${styledUsageAndModel}`;

					const contentWidth = Math.max(0, width - 1);
					const firstLine = ` ${padBetween(sessionAndUsage, cwd, contentWidth)}`;
					const statuses = [...footerData.getExtensionStatuses().values()]
						.map((text) => text.replace(/[\r\n\t ]+/g, " ").trim())
						.filter(Boolean).join(theme.fg("thinkingLow", " | "));
					const secondLine = statuses ? ` ${theme.fg("muted", statuses)}` : "";
					return [truncateToWidth(firstLine, width), truncateToWidth(secondLine, width)];
				},
			};
		});
	});
}
