/**
 * Vim motions over the transcript's text. Pure: rows are content rows of the
 * transcript's scroll view, columns are grapheme indexes within a row.
 */

export interface Pos {
	readonly row: number;
	readonly col: number;
}

export interface Line {
	readonly text: string;
	readonly graphemes: readonly string[];
	/** Cell where each grapheme starts. */
	readonly starts: readonly number[];
	/** Cells each grapheme covers. */
	readonly widths: readonly number[];
	readonly width: number;
}

/** Inclusive range of graphemes; linewise ranges cover whole rows. */
export interface Range {
	readonly start: Pos;
	readonly end: Pos;
	readonly linewise: boolean;
}

export interface Match {
	readonly start: Pos;
	readonly end: Pos;
	readonly wrapped: boolean;
}

type CharClass = "blank" | "word" | "punct" | "empty";

export const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function measureLine(text: string, cellWidth: (grapheme: string) => number): Line {
	const graphemes: string[] = [];
	const starts: number[] = [];
	const widths: number[] = [];
	let cell = 0;
	for (const { segment } of segmenter.segment(text)) {
		const width = cellWidth(segment);
		graphemes.push(segment);
		starts.push(cell);
		widths.push(width);
		cell += width;
	}
	return { text, graphemes, starts, widths, width: cell };
}

/** The transcript as text lines, measured lazily. */
export class Doc {
	readonly #texts: readonly string[];
	readonly #cellWidth: (grapheme: string) => number;
	readonly #lines = new Map<number, Line>();

	constructor(texts: readonly string[], cellWidth: (grapheme: string) => number) {
		this.#texts = texts;
		this.#cellWidth = cellWidth;
	}

	get rows(): number {
		return this.#texts.length;
	}

	text(row: number): string {
		return this.#texts[row] ?? "";
	}

	/** Use the unstyled text, with layout padding already stripped. Unlike
	 * pi-tui mouse selections, a deliberate final space (e.g. yw) matters. */
	selectedText({ start, end, linewise }: Range): string {
		const rows: string[] = [];
		for (let row = start.row; row <= end.row; row++) {
			if (linewise || (row !== start.row && row !== end.row)) rows.push(this.text(row));
			else {
				const from = row === start.row ? start.col : 0;
				const to = row === end.row ? end.col + 1 : undefined;
				rows.push(this.line(row).graphemes.slice(from, to).join(""));
			}
		}
		return rows.join("\n");
	}

	line(row: number): Line {
		let line = this.#lines.get(row);
		if (!line) {
			line = measureLine(this.text(row), this.#cellWidth);
			this.#lines.set(row, line);
		}
		return line;
	}
}

export function lastRow(doc: Doc): number {
	return Math.max(0, doc.rows - 1);
}

export function lastCol(line: Line): number {
	return Math.max(0, line.graphemes.length - 1);
}

export function clampPos(doc: Doc, pos: Pos): Pos {
	const row = Math.max(0, Math.min(lastRow(doc), pos.row));
	return { row, col: Math.max(0, Math.min(lastCol(doc.line(row)), pos.col)) };
}

export function comparePos(a: Pos, b: Pos): number {
	return a.row - b.row || a.col - b.col;
}

/** Start cell of the grapheme at pos. */
export function cellAt(doc: Doc, pos: Pos): number {
	return doc.line(pos.row).starts[pos.col] ?? 0;
}

/** Grapheme covering the given cell, or the last one when the line is shorter. */
export function colAtCell(line: Line, cell: number): number {
	for (let col = 0; col < line.graphemes.length; col++) {
		if (line.starts[col] + Math.max(1, line.widths[col]) > cell) return col;
	}
	return lastCol(line);
}

export function firstNonBlank(line: Line): number {
	const col = line.graphemes.findIndex((g) => !/^\s+$/u.test(g));
	return col === -1 ? lastCol(line) : col;
}

function classOf(doc: Doc, pos: Pos, big = false): CharClass {
	const grapheme = doc.line(pos.row).graphemes[pos.col];
	if (grapheme === undefined) return "empty";
	if (/^\s+$/u.test(grapheme)) return "blank";
	if (big || /^[\p{L}\p{N}_]/u.test(grapheme)) return "word";
	return "punct";
}

export function next(doc: Doc, pos: Pos): Pos | undefined {
	if (pos.col < lastCol(doc.line(pos.row))) return { row: pos.row, col: pos.col + 1 };
	return pos.row < lastRow(doc) ? { row: pos.row + 1, col: 0 } : undefined;
}

export function prev(doc: Doc, pos: Pos): Pos | undefined {
	if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
	return pos.row > 0 ? { row: pos.row - 1, col: lastCol(doc.line(pos.row - 1)) } : undefined;
}

export function docEnd(doc: Doc): Pos {
	const row = lastRow(doc);
	return { row, col: lastCol(doc.line(row)) };
}

/** w/W: an empty line counts as a word. On the last step of yw, stop
 * just past the last character rather than including the next line's indent. */
export function wordForward(doc: Doc, pos: Pos, big = false, count = 1, yank = false): Pos {
	for (let i = 1; i <= count; i++) {
		const start = classOf(doc, pos, big);
		let q = next(doc, pos);
		if (start === "word" || start === "punct") {
			while (q && q.row === pos.row && classOf(doc, q, big) === start) q = next(doc, q);
		}
		while (q && classOf(doc, q) === "blank") q = next(doc, q);
		if (yank && (!q || (i === count && q.row !== pos.row && start !== "empty"))) {
			return { row: pos.row, col: doc.line(pos.row).graphemes.length };
		}
		if (!q) return docEnd(doc);
		pos = q;
	}
	return pos;
}

/** `e`: end of the current or next word. */
export function wordEnd(doc: Doc, pos: Pos, big = false): Pos {
	let q = next(doc, pos);
	while (q && (classOf(doc, q) === "blank" || classOf(doc, q) === "empty")) q = next(doc, q);
	if (!q) return docEnd(doc);
	const cls = classOf(doc, q, big);
	for (let n = next(doc, q); n && n.row === q.row && classOf(doc, n, big) === cls; n = next(doc, n)) q = n;
	return q;
}

/** `b`: start of the current or previous word; an empty line counts as a word. */
export function wordBackward(doc: Doc, pos: Pos, big = false): Pos {
	let q = prev(doc, pos);
	while (q && classOf(doc, q) === "blank") q = prev(doc, q);
	if (!q) return { row: 0, col: 0 };
	const cls = classOf(doc, q, big);
	if (cls === "empty") return q;
	for (let p = prev(doc, q); p && p.row === q.row && classOf(doc, p, big) === cls; p = prev(doc, p)) q = p;
	return q;
}

/** Contiguous keyword, punctuation or whitespace under the cursor. */
export function wordAt(doc: Doc, pos: Pos, big = false): Range | undefined {
	const cls = classOf(doc, pos, big);
	if (cls === "empty") return undefined;
	let start = pos;
	let end = pos;
	for (let p = prev(doc, pos); p && p.row === pos.row && classOf(doc, p, big) === cls; p = prev(doc, p)) start = p;
	for (let p = next(doc, pos); p && p.row === pos.row && classOf(doc, p, big) === cls; p = next(doc, p)) end = p;
	return { start, end, linewise: false };
}

/** { / }: stop on the near edge of the next run of empty transcript rows. */
export function paragraph(doc: Doc, pos: Pos, forward: boolean): Pos {
	const step = forward ? 1 : -1;
	let row = pos.row;
	while (row >= 0 && row < doc.rows && !doc.text(row).trim()) row += step;
	while (row >= 0 && row < doc.rows && doc.text(row).trim()) row += step;
	if (row >= doc.rows) return docEnd(doc);
	return { row: Math.max(0, row), col: 0 };
}

export interface Find {
	readonly char: string;
	readonly forward: boolean;
	readonly till: boolean;
}

export function findChar(line: Line, col: number, find: Find, count: number, repeat: boolean): number | undefined {
	const step = find.forward ? 1 : -1;
	// After t/T the adjacent target would leave the cursor in place on ; or ,.
	if (repeat && find.till) col += step;
	for (let i = col + step; i >= 0 && i < line.graphemes.length; i += step) {
		if (line.graphemes[i] === find.char && --count === 0) return find.till ? i - step : i;
	}
	return undefined;
}

export type MotionKind = "inclusive" | "exclusive" | "linewise";

/** Convert Vim's motion endpoints into an inclusive, ordered selection.
 * Exclusive motions omit the higher endpoint even when moving backwards. */
export function motionRange(doc: Doc, from: Pos, to: Pos, kind: MotionKind): Range | undefined {
	const [start, stop] = comparePos(from, to) <= 0 ? [from, to] : [to, from];
	if (kind !== "exclusive") return { start, end: stop, linewise: kind === "linewise" };
	if (comparePos(start, stop) === 0) return undefined;
	const end = prev(doc, stop);
	if (!end) return undefined;
	const linewise = stop.col === 0 && start.col <= firstNonBlank(doc.line(start.row));
	return { start, end, linewise };
}

function escapeRegExp(text: string): string {
	return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/** Grapheme index containing the UTF-16 offset. */
function colAtOffset(line: Line, offset: number): number {
	let at = 0;
	for (let col = 0; col < line.graphemes.length; col++) {
		at += line.graphemes[col].length;
		if (at > offset) return col;
	}
	return lastCol(line);
}

function matchesIn(doc: Doc, row: number, pattern: RegExp): { start: number; end: number }[] {
	const text = doc.text(row);
	const found: { start: number; end: number }[] = [];
	pattern.lastIndex = 0;
	for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
		const line = doc.line(row);
		found.push({ start: colAtOffset(line, m.index), end: colAtOffset(line, m.index + m[0].length - 1) });
		if (m[0].length === 0) pattern.lastIndex++;
	}
	return found;
}

/**
 * Next match of a literal query strictly after (or before) pos, wrapping around
 * the document. Case-insensitive unless the query has an uppercase letter.
 */
export function search(doc: Doc, query: string, from: Pos, forward: boolean, wholeWord = false, count = 1): Match | undefined {
	if (query.length === 0 || doc.rows === 0) return undefined;
	const literal = escapeRegExp(query);
	const keyword = "[\\p{L}\\p{N}\\p{M}_]";
	const source = wholeWord ? `(?<!${keyword})${literal}(?!${keyword})` : literal;
	const pattern = new RegExp(source, /\p{Lu}/u.test(query) ? "gu" : "giu");
	const rows = doc.rows;
	const matches: Match[] = [];
	for (let i = 0; i <= rows; i++) {
		const step = forward ? i : -i;
		const row = (((from.row + step) % rows) + rows) % rows;
		const wrapped = forward ? from.row + i >= rows : from.row - i < 0;
		const found = matchesIn(doc, row, pattern);
		const candidates = forward ? found : found.reverse();
		for (const m of candidates) {
			if (i === 0 && forward && m.start <= from.col) continue;
			if (i === 0 && !forward && m.start >= from.col) continue;
			if (i === rows && forward && m.start > from.col) continue;
			if (i === rows && !forward && m.start < from.col) continue;
			const match = { start: { row, col: m.start }, end: { row, col: m.end }, wrapped };
			if (matches.length + 1 === count) return match;
			matches.push(match);
		}
	}
	// Counts larger than the number of matches need only one pass.
	if (!matches.length) return undefined;
	return { ...matches[(count - 1) % matches.length], wrapped: true };
}
