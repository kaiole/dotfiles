import {
	cellAt,
	clampPos,
	colAtCell,
	comparePos,
	type Doc,
	docEnd,
	type Find,
	findChar,
	firstNonBlank,
	lastCol,
	lastRow,
	type Match,
	type MotionKind,
	motionRange,
	paragraph,
	type Pos,
	type Range,
	search,
	segmenter,
	wordAt,
	wordBackward,
	wordEnd,
	wordForward,
} from "./motions.ts";
import { textObject } from "./objects.ts";

export type { Range } from "./motions.ts";

export type Key =
	| { readonly type: "char"; readonly char: string }
	| { readonly type: "paste"; readonly text: string }
	| { readonly type: "jump"; readonly row: number }
	| { readonly type: "escape" | "ctrlC" | "ctrlU" | "ctrlD" | "enter" | "backspace" };

/** What the browser sees of the viewport when a key arrives. */
export interface Frame {
	readonly doc: Doc;
	readonly top: number;
	readonly height: number;
}

export interface Result {
	readonly exit?: true;
	/** Copy this range, then show the cursor again. */
	readonly yank?: Range;
	/** Scroll the transcript so this row is at the top. */
	readonly top?: number;
	/** Follow new output again. */
	readonly follow?: true;
}

export type Mode = "normal" | "visual" | "visualLine";

interface Search {
	readonly forward: boolean;
	readonly origin: Pos;
	readonly originTop: number;
	readonly count: number;
	readonly yank: boolean;
	query: string;
	match: Match | undefined;
}

interface Command {
	readonly prefix: string;
	readonly yank: boolean;
	readonly count?: number;
}

interface Pattern {
	readonly query: string;
	readonly forward: boolean;
	readonly wholeWord: boolean;
}

function repeat(pos: Pos, count: number, move: (pos: Pos) => Pos): Pos {
	for (let i = 0; i < count; i++) {
		const target = move(pos);
		if (comparePos(pos, target) === 0) break;
		pos = target;
	}
	return pos;
}

/** Vim-style browse state: cursor, visual selection, counts and search. */
export class Browser {
	mode: Mode = "normal";
	cursor: Pos;
	anchor: Pos;
	message: string | undefined;
	#search: Search | undefined;
	#lastSearch: Pattern | undefined;
	#lastFind: Find | undefined;
	/** Cell column that j/k aim for; Infinity after `$`. */
	#want: number;
	#count = "";
	#yankCount: string | undefined;
	#prefix = "";

	constructor(cursor: Pos, doc: Doc) {
		this.cursor = cursor;
		this.anchor = cursor;
		this.#want = cellAt(doc, cursor);
	}

	get searching(): Search | undefined {
		return this.#search;
	}

	/** Count and operator typed so far, for the mode line. */
	get pending(): string {
		return (this.#yankCount === undefined ? "" : this.#yankCount + "y") + this.#count + this.#prefix;
	}

	/** What the transcript should highlight now. */
	selection(): Range {
		const match = this.#search?.match;
		if (match && this.mode === "normal") return { start: match.start, end: match.end, linewise: false };
		if (this.mode === "normal") return { start: this.cursor, end: this.cursor, linewise: false };
		const [start, end] = comparePos(this.anchor, this.cursor) <= 0 ? [this.anchor, this.cursor] : [this.cursor, this.anchor];
		return { start, end, linewise: this.mode === "visualLine" };
	}

	handle(key: Key, frame: Frame): Result {
		this.message = undefined;
		this.cursor = clampPos(frame.doc, this.cursor);
		this.anchor = clampPos(frame.doc, this.anchor);
		if (this.#search) return this.#handleSearch(key, frame);
		switch (key.type) {
			case "char":
				return this.#handleChar(key.char, frame);
			case "escape":
			case "ctrlC":
				if (!this.pending) this.mode = "normal";
				this.#clearPending();
				return {};
			case "jump":
				this.#clearPending();
				this.#goToRow(key.row, frame, false);
				return this.#position("z", frame);
			case "ctrlD":
			case "ctrlU": {
				const amount = Number(this.#count) || Math.max(1, Math.floor(frame.height / 2));
				this.#clearPending();
				return this.#halfPage(key.type === "ctrlD" ? amount : -amount, frame);
			}
			default:
				this.#clearPending();
				return {};
		}
	}

	#clearPending(): void {
		this.#count = "";
		this.#yankCount = undefined;
		this.#prefix = "";
	}

	/** Parse [count] [y [count]] [prefix] key. Once a two-key motion
	 * starts, even a digit or 'y' is its argument. */
	#command(char: string): Command | undefined {
		const prefix = this.#prefix;
		const yank = this.#yankCount !== undefined;
		if (!prefix) {
			if (/^[1-9]$/.test(char) || (char === "0" && this.#count)) {
				this.#count += char;
				return;
			}
			if (char === "y" && this.mode === "normal" && !yank) {
				this.#yankCount = this.#count;
				this.#count = "";
				return;
			}
			if ("gzfFtT".includes(char) || ("ia".includes(char) && (yank || this.mode !== "normal"))) {
				this.#prefix = char;
				return;
			}
		}

		// 2y3w is y6w. An absent count is distinct from 1 for G.
		const count = this.#count || this.#yankCount
			? Math.min(Number.MAX_SAFE_INTEGER, Number(this.#yankCount || 1) * Number(this.#count || 1))
			: undefined;
		this.#clearPending();
		return { prefix, yank, count };
	}

	#handleChar(char: string, frame: Frame): Result {
		const command = this.#command(char);
		if (!command) return {};
		const { prefix, yank, count } = command;
		const times = count ?? 1;

		const { doc } = frame;
		const { row, col } = this.cursor;
		const line = doc.line(row);
		if (prefix === "g") return char === "g" ? this.#goToRow(times - 1, frame, yank) : {};
		if (prefix === "z") {
			if (yank || !"ztb".includes(char)) return {};
			if (count) this.#goToRow(count - 1, frame, false);
			return this.#position(char, frame);
		}
		if (prefix === "i" || prefix === "a") {
			const range = textObject(doc, this.cursor, char, prefix === "a", times);
			if (!range) return {};
			if (yank) return this.#copy(range, frame);
			this.mode = range.linewise ? "visualLine" : "visual";
			const direction = comparePos(this.cursor, this.anchor);
			if (!direction) this.anchor = range.start;
			return this.#moveTo(direction < 0 ? range.start : range.end, frame);
		}
		if (prefix) {
			this.#lastFind = { char, forward: prefix === "f" || prefix === "t", till: prefix === "t" || prefix === "T" };
			return this.#find(this.#lastFind, times, false, yank, frame);
		}

		switch (char) {
			case "h":
				return this.#motion({ row, col: Math.max(0, col - times) }, frame, yank);
			case "l":
				return this.#motion({ row, col: Math.min(line.graphemes.length, col + times) }, frame, yank);
			case "j":
			case "k": {
				const target = row + (char === "j" ? times : -times);
				if (yank) return this.#goToRow(target, frame, true);
				return this.#moveVertical(target, frame);
			}
			case "w":
			case "W":
				return this.#motion(wordForward(doc, this.cursor, char === "W", times, yank), frame, yank);
			case "b":
			case "B": {
				const pos = repeat(this.cursor, times, (p) => wordBackward(doc, p, char === "B"));
				return this.#motion(pos, frame, yank);
			}
			case "e":
			case "E": {
				const pos = repeat(this.cursor, times, (p) => wordEnd(doc, p, char === "E"));
				return this.#motion(pos, frame, yank, "inclusive");
			}
			case "{":
			case "}": {
				const pos = repeat(this.cursor, times, (p) => paragraph(doc, p, char === "}"));
				const inclusive = char === "}" && comparePos(pos, docEnd(doc)) === 0;
				return this.#motion(pos, frame, yank, inclusive ? "inclusive" : "exclusive");
			}
			case ";":
			case ",": {
				const last = this.#lastFind;
				if (!last) return {};
				const find = char === ";" ? last : { ...last, forward: !last.forward };
				return this.#find(find, times, true, yank, frame);
			}
			case "0":
				return this.#motion({ row, col: 0 }, frame, yank);
			case "^":
				return this.#motion({ row, col: firstNonBlank(line) }, frame, yank);
			case "$": {
				const target = Math.min(lastRow(doc), row + times - 1);
				const result = this.#motion({ row: target, col: lastCol(doc.line(target)) }, frame, yank, "inclusive");
				if (!yank) this.#want = Number.POSITIVE_INFINITY;
				return result;
			}
			case "G":
				if (count) return this.#goToRow(count - 1, frame, yank);
				if (yank) return this.#goToRow(lastRow(doc), frame, true);
				this.#goToRow(lastRow(doc), frame, false);
				return { top: Math.max(0, doc.rows - frame.height), follow: true };
			case "/":
			case "?":
				this.#search = {
					forward: char === "/",
					origin: this.cursor,
					originTop: frame.top,
					count: times,
					yank,
					query: "",
					match: undefined,
				};
				return {};
			case "*":
			case "#": {
				const word = wordAt(doc, this.cursor);
				if (!word) return {};
				const query = doc.selectedText(word);
				if (!query.trim()) return {};
				this.#lastSearch = { query, forward: char === "*", wholeWord: /^[\p{L}\p{N}_]/u.test(query) };
				return this.#repeatSearch(true, times, yank, frame, word.start);
			}
			case "n":
			case "N":
				return this.#repeatSearch(char === "n", times, yank, frame, this.cursor);
			case "y":
				return yank ? this.#goToRow(row + times - 1, frame, true) : this.#copy(this.selection(), frame);
		}

		if (yank) return {};
		switch (char) {
			case "v":
			case "V": {
				const mode = char === "v" ? "visual" : "visualLine";
				if (this.mode === mode) this.mode = "normal";
				else {
					if (this.mode === "normal") this.anchor = this.cursor;
					this.mode = mode;
				}
				return {};
			}
			case "o":
				if (this.mode !== "normal") [this.anchor, this.cursor] = [this.cursor, this.anchor];
				return this.#reveal(frame);
			case "q":
				return { exit: true };
			default:
				return {};
		}
	}

	#find(find: Find, times: number, repeat: boolean, yank: boolean, frame: Frame): Result {
		const { row, col } = this.cursor;
		const target = findChar(frame.doc.line(row), col, find, times, repeat);
		if (target === undefined) return {};
		return this.#motion({ row, col: target }, frame, yank, find.forward ? "inclusive" : "exclusive");
	}

	/** All motions share the same endpoints in visual and operator-pending mode.
	 * Only y needs to distinguish an inclusive motion from an exclusive one. */
	#motion(to: Pos, frame: Frame, yank: boolean, kind: MotionKind = "exclusive"): Result {
		if (!yank) return this.#moveTo(to, frame);
		const range = motionRange(frame.doc, this.cursor, to, kind);
		return range ? this.#copy(range, frame) : {};
	}

	#copy(range: Range, frame: Frame): Result {
		const col = this.mode === "normal" ? this.cursor.col : Math.min(this.cursor.col, this.anchor.col);
		this.mode = "normal";
		const pos = range.linewise ? { row: range.start.row, col } : range.start;
		return { ...this.#moveTo(pos, frame), yank: range };
	}

	#moveTo(pos: Pos, frame: Frame): Result {
		this.cursor = clampPos(frame.doc, pos);
		this.#want = cellAt(frame.doc, this.cursor);
		return this.#reveal(frame);
	}

	#moveVertical(row: number, frame: Frame): Result {
		const target = Math.max(0, Math.min(lastRow(frame.doc), row));
		this.cursor = { row: target, col: colAtCell(frame.doc.line(target), this.#want) };
		return this.#reveal(frame);
	}

	#goToRow(row: number, frame: Frame, yank: boolean): Result {
		const target = Math.max(0, Math.min(lastRow(frame.doc), row));
		return this.#motion({ row: target, col: firstNonBlank(frame.doc.line(target)) }, frame, yank, "linewise");
	}

	#halfPage(delta: number, frame: Frame): Result {
		const maxTop = Math.max(0, frame.doc.rows - frame.height);
		const top = Math.max(0, Math.min(maxTop, frame.top + delta));
		return this.#moveVertical(this.cursor.row + delta, { ...frame, top });
	}

	#position(where: string, frame: Frame): Result {
		const offset = where === "t" ? 0 : where === "b" ? frame.height - 1 : Math.floor(frame.height / 2);
		return { top: Math.max(0, Math.min(frame.doc.rows - frame.height, this.cursor.row - offset)) };
	}

	/** Scroll just enough to show the cursor. */
	#reveal(frame: Frame): Result {
		const { row } = this.cursor;
		if (row < frame.top) return { top: row };
		if (row >= frame.top + frame.height) return { top: row - frame.height + 1 };
		return { top: frame.top };
	}

	#handleSearch(key: Key, frame: Frame): Result {
		const active = this.#search;
		if (!active) return {};
		switch (key.type) {
			case "escape":
			case "ctrlC":
			case "enter": {
				this.#search = undefined;
				this.cursor = clampPos(frame.doc, active.origin);
				if (key.type !== "enter" || !active.query) return { top: active.originTop };
				this.#lastSearch = { query: active.query, forward: active.forward, wholeWord: false };
				// Output can reflow between the preview and Enter.
				const match = search(frame.doc, active.query, this.cursor, active.forward, false, active.count);
				if (!match) {
					this.message = `Pattern not found: ${active.query}`;
					return { top: active.originTop };
				}
				if (match.wrapped) this.message = "Search wrapped";
				return this.#motion(match.start, { ...frame, top: active.originTop }, active.yank);
			}
			case "backspace":
				if (!active.query) return this.#handleSearch({ type: "escape" }, frame);
				active.query = active.query.slice(0, segmenter.segment(active.query).containing(active.query.length - 1)?.index);
				break;
			case "ctrlU":
				active.query = "";
				break;
			case "char":
				active.query += key.char;
				break;
			case "paste":
				active.query += key.text.replace(/[\r\n]+/g, " ");
				break;
			default:
				return {};
		}
		const origin = clampPos(frame.doc, active.origin);
		active.match = search(frame.doc, active.query, origin, active.forward, false, active.count);
		this.cursor = active.match ? active.match.start : origin;
		if (!active.match) return { top: active.originTop };
		return this.#reveal(frame);
	}

	#repeatSearch(sameDirection: boolean, times: number, yank: boolean, frame: Frame, from: Pos): Result {
		const last = this.#lastSearch;
		if (!last) {
			this.message = "No previous search";
			return {};
		}
		const forward = sameDirection === last.forward;
		const match = search(frame.doc, last.query, from, forward, last.wholeWord, times);
		if (!match) {
			this.message = `Pattern not found: ${last.query}`;
			return {};
		}
		if (match.wrapped) this.message = forward ? "Search hit bottom, continued at top" : "Search hit top, continued at bottom";
		return this.#motion(match.start, frame, yank);
	}
}
