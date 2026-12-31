import { comparePos, type Doc, firstNonBlank, lastCol, next, type Pos, prev, type Range, wordAt, wordEnd } from "./motions.ts";

function blank(doc: Doc, pos: Pos): boolean {
	return /^\s+$/u.test(doc.line(pos.row).graphemes[pos.col] ?? "");
}

/** Vim's aw and a" prefer trailing spaces, falling back to leading ones. */
function withSpace(doc: Doc, range: Range): Range {
	const { start, end } = range;
	const after = next(doc, end);
	if (after?.row === end.row && blank(doc, after)) return { ...range, end: wordAt(doc, after)!.end };
	const before = prev(doc, start);
	if (before?.row === start.row && blank(doc, before)) return { ...range, start: wordAt(doc, before)!.start };
	return range;
}

function word(doc: Doc, pos: Pos, big: boolean, around: boolean, count: number): Range | undefined {
	const range = wordAt(doc, pos, big);
	if (!range) return undefined;
	let { end } = range;
	const spaces = blank(doc, pos);
	if (around && spaces) end = wordEnd(doc, end, big);
	for (let i = 1; i < count; i++) {
		const p = next(doc, end);
		if (!p) break;
		end = around ? wordEnd(doc, end, big) : (wordAt(doc, p, big)?.end ?? p);
	}
	const result = { ...range, end };
	return around && !spaces ? withSpace(doc, result) : result;
}

/** Pair unescaped quotes left-to-right on the current row. */
function quoted(doc: Doc, pos: Pos, quote: string, around: boolean, count: number): Range | undefined {
	const { row } = pos;
	const chars = doc.line(row).graphemes;
	let open: number | undefined;
	for (let col = 0; col < chars.length; col++) {
		if (chars[col] === "\\") {
			col++;
			continue;
		}
		if (chars[col] !== quote) continue;
		if (open === undefined) open = col;
		else if (col < pos.col) open = undefined;
		else {
			const inset = around || count > 1 ? 0 : 1;
			if (open + inset > col - inset) return undefined;
			const range = { start: { row, col: open + inset }, end: { row, col: col - inset }, linewise: false };
			return around ? withSpace(doc, range) : range;
		}
	}
	return undefined;
}

/** Walk outwards from the cursor, skipping complete nested pairs. */
function delimiter(doc: Doc, pos: Pos | undefined, pair: string, forward: boolean, depth: number): Pos | undefined {
	const [open, close] = forward ? pair : [pair[1], pair[0]];
	const step = forward ? next : prev;
	for (let p = pos; p; p = step(doc, p)) {
		const char = doc.line(p.row).graphemes[p.col];
		if (char === open) depth++;
		if (char === close && --depth === 0) return p;
	}
	return undefined;
}

function bracketed(doc: Doc, pos: Pos, pair: string, around: boolean, count: number): Range | undefined {
	const line = doc.line(pos.row);
	const from = line.graphemes[pos.col] === pair[1] ? prev(doc, pos) : pos;
	let open = delimiter(doc, from, pair, false, count);
	if (!open && count === 1) {
		const col = line.graphemes.indexOf(pair[0], pos.col);
		if (col >= 0) open = { row: pos.row, col };
	}
	if (!open) return undefined;
	const close = delimiter(doc, next(doc, open), pair, true, 1);
	if (!close) return undefined;
	if (around) return { start: open, end: close, linewise: false };

	const start = next(doc, open);
	// A closing delimiter on its own line doesn't contribute its indentation.
	const ownLine = open.row !== close.row && firstNonBlank(doc.line(close.row)) === close.col;
	const end = prev(doc, ownLine ? { row: close.row, col: 0 } : close);
	if (!start || !end || comparePos(start, end) > 0) return undefined;
	return { start, end, linewise: ownLine && open.col === lastCol(doc.line(open.row)) };
}

export function textObject(doc: Doc, pos: Pos, key: string, around: boolean, count: number): Range | undefined {
	if (key === "w" || key === "W") return word(doc, pos, key === "W", around, count);
	if (key === '"' || key === "'" || key === "`") return quoted(doc, pos, key, around, count);
	const pair = key === "b" ? "()" : key === "B" ? "{}" : ["()", "[]", "{}", "<>"].find((p) => p.includes(key));
	return pair ? bracketed(doc, pos, pair, around, count) : undefined;
}
