import { diffOptions, git, options, withoutFilters } from "../git.ts";

export type DiffStats = { files: number; added: number; removed: number };

// Compare the whole working tree with HEAD once, so a partially staged file
// isn't counted twice. --shortstat keeps output bounded even in large repos.
export async function readDiff(cwd: string, signal?: AbortSignal): Promise<DiffStats | undefined> {
	const opts = await withoutFilters(options(cwd, signal));
	opts.env.LC_ALL = "C";
	const { output } = await git(opts, ["diff", ...diffOptions, "--shortstat", "HEAD", "--"], 1024);
	const summary = output.toString();
	const files = Number(summary.match(/(\d+) files? changed/)?.[1]);
	if (!files) return;
	return {
		files,
		added: Number(summary.match(/(\d+) insertions?/)?.[1] ?? 0),
		removed: Number(summary.match(/(\d+) deletions?/)?.[1] ?? 0),
	};
}

export function watchDiff(cwd: string, changed: (stats?: DiffStats) => void) {
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	let running = false;
	let pending = false;
	async function refresh() {
		if (controller.signal.aborted) return;
		if (running) {
			pending = true;
			return;
		}
		running = true;
		// Missing Git, non-repositories and unborn branches have no HEAD diff.
		const stats = await readDiff(cwd, controller.signal).catch(() => undefined);
		running = false;
		if (controller.signal.aborted) return;
		changed(stats);
		if (pending) {
			pending = false;
			schedule();
		}
	}
	function schedule() {
		if (timer || controller.signal.aborted) return;
		timer = setTimeout(() => {
			timer = undefined;
			void refresh();
		}, 500);
	}
	void refresh();
	return { schedule, dispose() {
		clearTimeout(timer);
		controller.abort();
	} };
}
