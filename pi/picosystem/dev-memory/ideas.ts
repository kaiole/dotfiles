import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CACHE_MS = 2_000;
const MAX_SUGGESTIONS = 20;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Cs}\u2028\u2029]/u;
// Keep the insertion separate from the editor's menu-ranking value. A symbol
// does not collide with other providers and survives shallow copies of items.
const ideaInsertion = Symbol("idea insertion");
type IdeaItem = AutocompleteItem & { [ideaInsertion]?: string };
type Idea = { key: string; project: string; slug: string; path: string };

function parseIdeas(stdout: string, home: string): Idea[] {
	const entries: unknown = JSON.parse(stdout);
	if (!Array.isArray(entries) || unsafeText.test(home)) return [];
	const ideas: Idea[] = [];
	const seen = new Set<string>();
	for (const key of entries) {
		if (typeof key !== "string" || unsafeText.test(key) || seen.has(key)) continue;
		const parts = key.split("/");
		if (parts.length < 2 || parts.some(part => !part || part === "." || part === "..")) continue;
		// The CLI checks the on-disk layout and regular README; don't read it here.
		seen.add(key);
		const path = join(home, "mem", "ideas", key, "README.md");
		const slug = parts.pop()!;
		ideas.push({ key, project: parts.join("/"), slug, path });
	}
	return ideas;
}

function prefixAtCursor(lines: string[], line: number, col: number): string | undefined {
	const before = (lines[line] ?? "").slice(0, col);
	// Leave Pi shell and slash commands (including slash arguments) to the
	// existing provider. Let it own quoted paths, too.
	const first = (line === 0 ? before : lines[0] ?? "").trimStart();
	if (first.startsWith("!") || /^\/[^/\s]*(?:\s|$)/.test(first) || (before.split('"').length % 2 === 0)) return;
	const prefix = before.match(/(?:^|[\s=])[(\[{<`]*(@[^\s@"'=\\]*)$/u)?.[1];
	if (!prefix) return;
	const query = prefix.slice(1);
	if (/^(?:[~/]|\.{1,2}(?:\/|$))/.test(query) || unsafeText.test(query)) return;
	return prefix;
}

export function addIdeaAutocomplete(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	projectPath: (launch: string, home: string) => Promise<string | undefined>,
	lifetime: AbortSignal,
) {
	let environment: ReturnType<typeof resolveEnvironment> | undefined;
	let inflight: Promise<Idea[]> | undefined;
	let cached: { until: number; ideas: Idea[] } | undefined;

	async function resolveEnvironment() {
		const home = await realpath(homedir());
		const [launch, cfcDir] = await Promise.all([ctx.cwd, join(home, "cfc")]
			.map(path => realpath(path).catch(() => undefined)));
		const project = launch ? await projectPath(launch, home) : undefined;
		return { home, project, cfc: !!launch && (launch === cfcDir || project === "cfc") };
	}

	function getIdeas({ home, project, cfc }: Awaited<ReturnType<typeof resolveEnvironment>>) {
		if (cached && Date.now() < cached.until) return Promise.resolve(cached.ideas);
		return inflight ??= (async () => {
			const result = await pi.exec(join(home, ".local/bin/idea"), ["list", "--json"], {
				cwd: home, timeout: 1_500, maxBuffer: 1024 * 1024, signal: lifetime,
			});
			if (result.code !== 0 || result.killed || result.truncated) return [];
			const rank = (idea: Idea) => !cfc && idea.project === project ? 0 : 1;
			return parseIdeas(result.stdout, home).sort((a, b) =>
				rank(a) - rank(b) || a.slug.localeCompare(b.slug) || a.project.localeCompare(b.project));
		})().catch(() => []).then(ideas => {
			cached = { ideas, until: Date.now() + CACHE_MS };
			inflight = undefined;
			return ideas;
		});
	}

	async function findIdeas(query: string, signal: AbortSignal) {
		const context = await (environment ??= resolveEnvironment());
		if (lifetime.aborted || signal.aborted) return;
		const items: IdeaItem[] = [];
		for (const idea of await getIdeas(context)) {
			if (!idea.slug.toLowerCase().startsWith(query) && !idea.key.toLowerCase().startsWith(query)) continue;
			const insertion = /[\s"'\\]/u.test(idea.path) ? JSON.stringify(idea.path) : idea.path;
			items.push({ value: insertion, label: `${idea.slug} · ${idea.project}`, [ideaInsertion]: insertion });
			if (items.length >= MAX_SUGGESTIONS && !(context.cfc && query === "")) break;
		}
		return { items, cfc: context.cfc };
	}

	ctx.ui.addAutocompleteProvider((current): AutocompleteProvider => ({
		triggerCharacters: [...new Set(["@", ...(current.triggerCharacters ?? [])])],
		async getSuggestions(lines, line, col, options) {
			const native = () => current.getSuggestions(lines, line, col, options);
			const prefix = prefixAtCursor(lines, line, col);
			if (lifetime.aborted || options.signal.aborted || !prefix) return native();
			const query = prefix.slice(1);
			const directory = query.slice(0, query.lastIndexOf("/") + 1);
			// A scoped relative directory (including one accepted via Pi's native
			// menu) is also an explicit path. Nonexistent scopes can match ideas.
			if (directory && await stat(join(ctx.cwd, directory)).then(s => s.isDirectory(), () => false)) return native();
			if (lifetime.aborted || options.signal.aborted) return native();
			const [other, matches] = await Promise.all([
				native(), findIdeas(query.toLowerCase(), options.signal).catch(() => undefined),
			]);
			if (lifetime.aborted || options.signal.aborted) return null;
			// Pi uses one replacement prefix per menu. Never apply another
			// provider's items to a different span than the one it computed.
			if (!matches?.items.length || (other && other.prefix !== prefix)) return other;
			if (matches.cfc) {
				// Pi highlights an exact value/prefix match even if other rows
				// precede it. Keep the first idea selected without hiding files.
				matches.items[0].value = prefix;
				return { prefix, items: [...matches.items, ...(other?.items ?? [])] };
			}
			return { prefix, items: [...(other?.items ?? []), ...matches.items] };
		},
		applyCompletion(lines, line, col, item: IdeaItem, prefix) {
			const path = item[ideaInsertion];
			if (path === undefined) return current.applyCompletion(lines, line, col, item, prefix);
			if (lifetime.aborted || prefix !== prefixAtCursor(lines, line, col)) {
				return { lines, cursorLine: line, cursorCol: col };
			}
			const text = lines[line] ?? "";
			const start = col - prefix.length;
			const after = text.slice(col);
			const separator = after && !/^[\s)\]}>`,.!?;:]/u.test(after) ? " " : "";
			const next = [...lines];
			next[line] = text.slice(0, start) + path + separator + after;
			return { lines: next, cursorLine: line, cursorCol: start + path.length + separator.length };
		},
		shouldTriggerFileCompletion(lines, line, col) {
			return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
		},
	}));
}
