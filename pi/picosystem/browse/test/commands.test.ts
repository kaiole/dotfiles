import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Browser, type Frame, type Key, type Result } from "../browser.ts";
import { Doc } from "../motions.ts";

function transcript(...lines: string[]): Frame {
	return { doc: new Doc(lines, () => 1), top: 0, height: 4 };
}

function run(frame: Frame, input: string, col = 0, row = 0) {
	const b = new Browser({ row, col }, frame.doc);
	let result: Result = {};
	for (const char of input) {
		const key: Key = char === "\x1b" ? { type: "escape" } : char === "\r" ? { type: "enter" } : { type: "char", char };
		result = b.handle(key, frame);
	}
	return { b, ...result };
}

describe("navigation", () => {
	it("W B E treat punctuation as part of a nonblank run", () => {
		const f = transcript("foo.bar /tmp/x-y", "", "  next");
		assert.deepEqual(run(f, "W").b.cursor, { row: 0, col: 8 });
		assert.deepEqual(run(f, "WE").b.cursor, { row: 0, col: 15 });
		assert.deepEqual(run(f, "3W").b.cursor, { row: 2, col: 2 });
		assert.deepEqual(run(f, "3B", 2, 2).b.cursor, { row: 0, col: 0 });
		assert.deepEqual(run(f, "2E").b.cursor, { row: 0, col: 15 });
	});

	it("skips runs of blanks between paragraphs and stops at transcript edges", () => {
		const f = transcript("one", "", "", "two", "three", "", "last");
		assert.deepEqual(run(f, "}").b.cursor, { row: 1, col: 0 });
		assert.deepEqual(run(f, "3}").b.cursor, { row: 6, col: 3 });
		assert.deepEqual(run(f, "G2{").b.cursor, { row: 2, col: 0 });
		assert.deepEqual(run(f, "G3{").b.cursor, { row: 0, col: 0 });
	});

	it("zt zz zb move only the viewport, clamped at the edges", () => {
		const f = transcript("a", "b", "c", "d", "e", "f", "g", "h", "i");
		assert.equal(run(f, "5ggzt").top, 4);
		assert.equal(run(f, "5ggzz").top, 2);
		assert.equal(run(f, "5ggzb").top, 1);
		assert.equal(run(f, "1zb").top, 0);
		assert.equal(run(f, "9zt").top, 5);
		assert.deepEqual(run(f, "vjzz").b.selection(), run(f, "vj").b.selection());
	});

	it("finds the nth character, reverses without changing ; and stays on the row", () => {
		const f = transcript("a1b1c1d漢", "x");
		assert.equal(run(f, "2f1").b.cursor.col, 3);
		assert.equal(run(f, "2f1;,;").b.cursor.col, 5);
		assert.deepEqual(run(f, "fx").b.cursor, { row: 0, col: 0 });
		assert.equal(run(f, "f漢2F1").b.cursor.col, 3);
		assert.equal(run(f, "f漢2F1,").b.cursor.col, 5);
	});

	it("repeats t/T past the adjacent match", () => {
		const f = transcript("a: bc: def: g");
		assert.equal(run(f, "t:;").b.cursor.col, 4);
		assert.equal(run(f, "t:;;").b.cursor.col, 9);
		assert.equal(run(f, "t:;;,").b.cursor.col, 6);
		assert.equal(run(f, "$T:;").b.cursor.col, 6);
	});
});

function yank(f: Frame, input: string, col = 0, row = 0): string | undefined {
	const { yank: range } = run(f, input, col, row);
	return range && f.doc.selectedText(range);
}

describe("yank operator", () => {
	it("copies whole rows with yy, vertical motions and absolute jumps without enabling follow", () => {
		const f = transcript(" first", "  second", "third", "", "last");
		assert.equal(yank(f, "yy", 3, 1), "  second");
		assert.equal(yank(f, "2y2y", 3, 1), "  second\nthird\n\nlast");
		assert.equal(yank(f, "yk", 2, 1), " first\n  second");
		assert.equal(yank(f, "yj", 2, 1), "  second\nthird");
		assert.equal(yank(f, "ygg", 2, 1), " first\n  second");
		assert.equal(yank(f, "y3G", 2, 1), "  second\nthird");
		const result = run(f, "yG", 5, 1);
		assert.equal(result.follow, undefined);
		assert.equal(result.yank?.linewise, true);
		assert.equal(result.yank?.end.row, 4);
		assert.deepEqual(result.b.cursor, { row: 1, col: 5 });
	});

	it("respects inclusive and exclusive ends in both directions", () => {
		const f = transcript("  foo.bar  baz", "  next");
		assert.equal(yank(f, "yw", 2), "foo");
		assert.equal(yank(f, "yW", 2), "foo.bar  ");
		assert.equal(yank(f, "yE", 2), "foo.bar");
		assert.equal(yank(f, "y3w", 2), "foo.bar  ");
		assert.equal(yank(f, "yw", 11), "baz");
		assert.equal(yank(f, "y2w", 11), "baz\n  next");
		assert.equal(yank(f, "y9w", 11), "baz\n  next");
		assert.equal(yank(f, "yB", 11), "foo.bar  ");
		assert.equal(yank(f, "y^", 5), "foo");
		assert.equal(yank(f, "y0", 5), "  foo");
		assert.equal(yank(f, "y$", 5), ".bar  baz");
		assert.equal(yank(f, "yl", 13), "z");
		assert.equal(yank(f, "y2h", 4), "fo");
		assert.equal(yank(f, "yh"), undefined);
	});

	it("composes with character finds, repeats, searches and paragraphs", () => {
		const f = transcript("a: bc: def", "more", "", "last");
		assert.equal(yank(f, "y2f:"), "a: bc:");
		assert.equal(yank(f, "y2t:"), "a: bc");
		assert.equal(yank(f, "yF:", 7), ": ");
		assert.equal(yank(f, "yT:", 7), " ");
		assert.equal(yank(f, "f:y;"), ": bc:");
		assert.equal(yank(f, "yfx"), undefined);
		assert.equal(yank(f, "y/def\r"), "a: bc: ");
		assert.equal(yank(f, "y?bc\r", 7), "bc: ");
		assert.equal(yank(f, "/:\ryn"), ": bc");
		assert.equal(yank(f, "y}"), "a: bc: def\nmore");
	});

	it("cancels partial commands and never leaks a pending yank", () => {
		const f = transcript("a: bc: def");
		assert.equal(run(f, "2y3f").b.pending, "2y3f");
		for (const cmd of ["2y3f\x1b", "y/def\x1b", "yx", "yf?"]) {
			const result = run(f, cmd + "l");
			assert.equal(result.yank, undefined);
			assert.equal(result.b.pending, "");
			assert.equal(result.b.cursor.col, 1);
		}
	});
});

describe("text objects", () => {
	it("selects words, WORDs, punctuation and adjacent space for both y and v", () => {
		const f = transcript("one /tmp/文.txt  end");
		assert.equal(yank(f, "yiw", 9), "文");
		assert.equal(yank(f, "yiW", 9), "/tmp/文.txt");
		assert.equal(yank(f, "viWy", 9), "/tmp/文.txt");
		assert.equal(yank(f, "viwy", 8), "/");
		assert.equal(yank(f, "yaw", 1), "one ");
		assert.equal(yank(f, "yaW", 9), "/tmp/文.txt  ");
		assert.equal(yank(f, "yaw", 17), "  end");
		assert.equal(yank(f, "y2iw", 1), "one ");
		assert.equal(yank(f, "yiw", 14), "  ");
		assert.equal(yank(transcript("foo bar"), "vwiwy"), "foo bar");
	});

	it("handles escaped quotes and looks ahead on the current row", () => {
		const f = transcript('log "one" then "a\\"b" and `code`', "x = 'word'");
		assert.equal(yank(f, 'yi"'), "one");
		assert.equal(yank(f, 'yi"', 12), 'a\\"b');
		assert.equal(yank(f, 'va"y', 2), '"one" ');
		assert.equal(yank(f, "yi`"), "code");
		assert.equal(yank(f, "yi'", 0, 1), "word");
		assert.equal(yank(f, "yi'"), undefined);
	});

	it("selects nested pairs from either delimiter, including across rows", () => {
		const f = transcript("call(a, (b+c)) {", "  [one]", "  <two>", "}");
		assert.equal(yank(f, "yi(", 8), "b+c");
		assert.equal(yank(f, "vi)y", 12), "b+c");
		assert.equal(yank(f, "y2i(", 10), "a, (b+c)");
		assert.equal(yank(f, "ya(", 10), "(b+c)");
		assert.equal(yank(f, "yi{", 3, 1), "  [one]\n  <two>");
		assert.equal(yank(f, "ya]", 3, 1), "[one]");
		assert.equal(yank(f, "yi<", 3, 2), "two");
		assert.equal(yank(transcript("a()"), "yi("), undefined);
		assert.equal(yank(transcript("a(unclosed"), "yi("), undefined);
	});
});

describe("search and line jumps", () => {
	it("? previews backwards, cancels with scroll restored, and sets the direction of n", () => {
		const f = { ...transcript("word", "word", "word", "word", "word", "word"), top: 2 };
		const preview = run(f, "?word", 0, 2);
		assert.equal(preview.b.searching?.forward, false);
		assert.equal(preview.top, 1);
		assert.equal(preview.b.handle({ type: "escape" }, { ...f, top: 1 }).top, 2);
		assert.equal(preview.b.cursor.row, 2);
		assert.equal(run(f, "?word\rn", 0, 2).b.cursor.row, 0);
		assert.equal(run(f, "?word\r2N", 0, 2).b.cursor.row, 3);
	});

	it("* and # search whole keywords from inside a word and remember boundaries", () => {
		const f = transcript("café", "decafé café_1", "CAFÉ", "café");
		assert.deepEqual(run(f, "*", 2).b.cursor, { row: 2, col: 0 });
		assert.equal(run(f, "*2n", 2).b.cursor.row, 0);
		assert.equal(run(f, "#", 2).b.cursor.row, 3);
		assert.equal(run(f, "#n", 2).b.cursor.row, 2);
		assert.deepEqual(run(f, "#n/café\r2n", 2).b.cursor, { row: 1, col: 2 });
	});

	it("rechecks the search on confirmation after transcript changes", () => {
		const { b } = run(transcript("one", "two", "target"), "y/target");
		const changed = transcript("one", "different");
		const result = b.handle({ type: "enter" }, changed);
		assert.equal(result.yank, undefined);
		assert.equal(b.cursor.row, 0);
		assert.match(b.message ?? "", /not found/);
	});

	it("centers a picked row, extends visual selection and leaves literal search intact", () => {
		const f = transcript("start", "a", "b", "  chosen", "c", "d", "end");
		const { b } = run(f, "/end\rV");
		assert.equal(b.handle({ type: "jump", row: 3 }, f).top, 1);
		assert.deepEqual(b.cursor, { row: 3, col: 2 });
		assert.equal(b.selection().end.row, 6);
		b.handle({ type: "escape" }, f);
		b.handle({ type: "char", char: "n" }, f);
		assert.deepEqual(b.cursor, { row: 6, col: 0 });
	});
});
