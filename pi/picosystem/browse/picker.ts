import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	fuzzyFilter,
	getSelectPageIndex,
	Input,
	type KeybindingsManager,
	truncateToWidth,
	type TUI,
} from "@earendil-works/pi-tui";
import type { Doc } from "./motions.ts";

/** Rank a snapshot, not live output: a streaming answer mustn't move the
 * selection while the user is choosing. Row numbers disambiguate duplicates. */
export function linePicker(
	doc: Doc,
	tui: TUI,
	theme: Theme,
	kb: KeybindingsManager,
	done: (row: number | undefined) => void,
): Component & Focusable {
	const input = new Input({ prompt: "Find line › " });
	const rows: number[] = [];
	for (let row = doc.rows - 1; row >= 0; row--) {
		if (doc.text(row).trim()) rows.push(row);
	}
	let results = rows;
	let selected = 0;
	const pageSize = () => Math.max(1, Math.min(10, tui.terminal.rows - 4));

	return {
		get focused() { return input.focused; },
		set focused(value) { input.focused = value; },
		invalidate() { input.invalidate(); },
		handleInput(data) {
			if (kb.matches(data, "tui.select.cancel")) return done(undefined);
			if (kb.matches(data, "tui.select.confirm")) {
				if (results.length) done(results[selected]);
				return;
			}
			const page = getSelectPageIndex(kb, data, selected, results.length, pageSize());
			if (page !== undefined) selected = page;
			else if (kb.matches(data, "tui.select.up")) selected = selected ? selected - 1 : Math.max(0, results.length - 1);
			else if (kb.matches(data, "tui.select.down")) selected = selected + 1 < results.length ? selected + 1 : 0;
			else {
				const before = input.getValue();
				input.handleInput(data);
				if (before !== input.getValue()) {
					results = fuzzyFilter(rows, input.getValue(), (row) => doc.text(row).trim());
					selected = 0;
				}
			}
			tui.requestRender();
		},
		render(width) {
			const size = pageSize();
			const start = Math.max(0, Math.min(selected - Math.floor(size / 2), results.length - size));
			const digits = String(doc.rows).length;
			const lines = [...input.render(width)];
			for (let i = start; i < Math.min(start + size, results.length); i++) {
				const row = results[i];
				const label = String(row + 1).padStart(digits);
				const text = doc.text(row).trimStart();
				lines.push(i === selected
					? theme.fg("accent", `→ ${label}  ${text}`)
					: theme.fg("dim", `  ${label}  `) + text);
			}
			if (!results.length) lines.push(theme.fg("warning", "  No matching lines"));
			const count = results.length ? `${selected + 1}/${results.length}  ` : "";
			lines.push(theme.fg("dim", `${count}↑↓ move  Enter jump  Esc cancel`));
			return lines.map((line) => truncateToWidth(line, width));
		},
	};
}
