import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";
import { patch } from "../patch.ts";

// Standalone checks don't install Pi. Only 界 takes two cells in these fixtures.
const tui = `
  export const visibleWidth = s => s.replaceAll("界", "xx").length;
  export const isKeyRepeat = s => s.includes(":2");
  export function sliceByColumn(s, start, width, strict) {
    if (start || !strict) throw new Error("expected a strict prefix");
    let part = s.slice(0, width);
    while (visibleWidth(part) > width) part = part.slice(0, -1);
    return part;
  }
`;
const hooks = registerHooks({ resolve(name, context, next) {
  if (name === "@earendil-works/pi-tui") return { url: `data:text/javascript,${encodeURIComponent(tui)}`, shortCircuit: true };
  return next(name, context);
} });
const { review } = await import("../review.ts");
hooks.deregister();

// Don't wait two minutes for an open dialog if a frame assertion fails.
const dialogs: AbortController[] = [];
afterEach(() => { for (const stop of dialogs.splice(0)) stop.abort(); });

function prompt(details = "Operation", accept: Parameters<typeof review>[3] = "Allow once", title = "Review?") {
  const stop = new AbortController();
  dialogs.push(stop);
  const terminal = { columns: 80, rows: 24 };
  const tui = { terminal, requestRender() {} };
  const styles: { text: string; fg?: string; bg?: string; bold?: boolean; inverse?: boolean }[] = [];
  const theme = {
    fg(role: string, text: string) { styles.push({ text, fg: role }); return text; },
    style(text: string, style: object) { styles.push({ text, ...style }); return text; },
  };
  const repeats: Record<string, string> = { "\x1b[1;1:2B": "down", "\x1b[13;1:2u": "confirm", "\x1b[6;1:2~": "pageDown" };
  const keys = { matches: (data: string, id: string) => id === `tui.select.${repeats[data] ?? data}` };
  const answers: boolean[] = [];
  let component: any, options: any;
  const ui: any = { custom(factory: Function, opts: object) {
    options = opts;
    return new Promise(resolve => {
      component = factory(tui, theme, keys, (ok: boolean) => {
        answers.push(ok);
        component?.dispose();
        resolve(ok);
      });
    });
  } };
  const result = review(ui, title, details, accept, stop.signal);
  function screen() {
    styles.length = 0;
    const lines: string[] = component.render(terminal.columns);
    assert.ok(lines.length <= terminal.rows && lines.every(s => s.replaceAll("界", "xx").length <= terminal.columns));
    return lines;
  }
  function render() { return screen().filter(Boolean); }
  function key(data: string) { component.handleInput(data); }
  return { stop, terminal, theme, keys, answers, result, render, screen, styles, key, options, component };
}

test("a visible permission overlay defaults to cancel and requires an explicit, rendered selection", async () => {
  for (const end of ["default", "cancel", "queued", "confirm"]) {
    const p = prompt("Run in /local?", "Run agent");
    assert.equal(p.options.overlay, true);
    assert.deepEqual(p.options.blocked, { kind: "permission", message: "Review?" });
    assert.equal(p.component.capturesViewportInput, true);
    assert.match(p.render().at(-4)!, /› Cancel/);
    if (end !== "default") p.key("down");
    if (end === "cancel" || end === "confirm") assert.match(p.render().at(-3)!, /› Run agent/);
    p.key(end === "cancel" ? "cancel" : "confirm");
    assert.equal(await p.result, end === "confirm");
    p.stop.abort();
    assert.deepEqual(p.answers, [end === "confirm"]);
  }
});

test("the desktop card centers a readable consent on a full viewport, covering the editor", async () => {
  const paragraph = "This CLI runs its own agent with your account, settings, tools and filesystem access. Pi tool rules do not apply.";
  const p = prompt(`Directory: "/work"\n${paragraph}`, "Run agent", "Run Codex?");
  Object.assign(p.terminal, { columns: 160, rows: 48 });
  assert.equal(p.options.overlayOptions.width, "100%");
  const screen = p.screen();
  assert.equal(screen.length, 48);
  const card = screen.filter(Boolean);
  assert.equal(screen.indexOf(card[0]), Math.floor((48 - card.length) / 2));
  const rows = card.map(s => {
    assert.equal(s.search(/\S/), 34);
    assert.equal(s.length, 34 + 92);
    return s.trim();
  });
  assert.match(rows[0], /^╭─+╮$/);
  assert.match(rows.at(-1)!, /^╰─+╯$/);
  assert.ok(rows.slice(1, -1).every(s => /^│.*│$|^├─+┤$/.test(s)));
  assert.doesNotMatch(rows.join("\n"), /[|]|│  : /);
  assert.deepEqual(rows.slice(1, 7).map(s => s.slice(1, -1).trim()), [
    "Run Codex?", "", 'Directory: "/work"', "", paragraph.split(" Pi tool")[0], "Pi tool rules do not apply.",
  ]);
  assert.match(rows.at(-5)!, /^├─+┤$/);
  assert.match(rows.at(-4)!, /› Cancel/);
  assert.match(rows.at(-3)!, /  Run agent/);
  assert.match(rows.at(-2)!, /↑↓ choose.*Enter confirm.*Esc cancel/);
  const body = p.styles.filter(s => s.fg === "text" && s.text).map(s => s.text);
  assert.equal(body[1] + body[2], paragraph, "word breaks keep the separator verbatim");
  assert.ok(p.styles.some(s => s.text === "Run Codex?" && s.bold && s.fg === "accent"));
  assert.ok(p.styles.some(s => s.bg === "customMessageBg"));
  assert.deepEqual(p.styles.filter(s => s.inverse && s.bold).map(s => s.text.trim()), ["› Cancel"]);
  p.key("down"); p.render();
  assert.deepEqual(p.styles.filter(s => s.inverse && s.bold).map(s => s.text.trim()), ["› Run agent"]);
  p.key("confirm");
  assert.equal(await p.result, true);
});

test("wrapping a directory never hides spaces in the frame padding, including before a wide cell", async () => {
  async function render(path: string, accept: "Run agent" | "Read models") {
    const p = prompt(`Directory: "${path}"`, accept);
    p.terminal.columns = 44; // 34 content cells
    const frame = p.render();
    assert.match(frame[4], /│  : /);
    p.key("confirm");
    assert.equal(await p.result, false);
    return frame;
  }
  const wide = "/" + "x".repeat(20);
  for (const accept of ["Run agent", "Read models"] as const) {
    assert.notDeepEqual(await render("/work/abc abcdefghijklmnop", accept), await render("/work/abc  abcdefghijklmnop", accept));
    assert.notDeepEqual(await render(wide + "界", accept), await render(wide + " 界", accept));
  }
});

test("literal review fits wide cells at a wrap boundary and preserves spaces before frame padding", async () => {
  const parts = ["/" + "x".repeat(82), "界  y   "];
  const p = prompt(parts.join(""));
  p.terminal.columns = 120;
  const rows = p.render();
  assert.ok(rows.every(s => s.replaceAll("界", "xx").length === 14 + 92));
  assert.match(rows[3], /│  \| \/x+   │$/);
  assert.match(rows[4], /│  : 界  y/);
  assert.ok(p.styles.some(s => s.text === parts[1]), "trailing spaces reach the renderer");
  p.key("cancel");
  assert.equal(await p.result, false);
});

test("the smallest usable pane pages consent without cropping the longest action", async () => {
  const p = prompt("Details", "Read models");
  Object.assign(p.terminal, { columns: 20, rows: 3 });
  const first = p.render();
  assert.equal(first[0], "Review?");
  assert.match(first[1], /PgDn 1\/2/);
  assert.doesNotMatch(first[2], /Read models/);
  p.key("pageDown");
  const last = p.render();
  assert.equal(last[0], "Details");
  assert.equal(last[2], "[Cancel] Read models");
  p.key("down");
  assert.equal(p.render()[2], "Cancel [Read models]");
  p.key("confirm");
  assert.equal(await p.result, true);
});

test("catalog and tier consent stay visible and default to Cancel at the minimum width", async () => {
  for (const accept of ["Read models", "Use tier"] as const) {
    for (const select of [false, true]) {
      const p = prompt("Details", accept);
      p.terminal.columns = 20;
      assert.equal(p.render().at(-1), `[Cancel] ${accept}`);
      if (select) {
        p.key("down");
        assert.ok(p.render().at(-1)?.includes(`[${accept}]`));
      }
      p.key("confirm");
      assert.equal(await p.result, select);
    }
  }
});

test("large patch pages reconstruct the entire escaped review before a grant is possible", async () => {
  const diff = ("+  \t\\t  \"quoted\"  \n" + "-".repeat(90) + "\n").repeat(100);
  const { details } = patch({ type: "fileChange", id: "call", status: "inProgress",
    changes: [{ path: "file", kind: { type: "update", move_path: null }, diff }] }, "/work")!;
  const p = prompt(details);
  Object.assign(p.terminal, { columns: 27, rows: 7 });
  const lines: string[] = [];
  for (let pages = 0;; pages++) {
    assert.ok(pages < 200);
    const frame = p.render();
    for (const row of frame.slice(0, -2)) {
      if (row.startsWith("| ")) lines.push(row.slice(2));
      else {
        assert.ok(row.startsWith(": "));
        lines[lines.length - 1] += row.slice(2);
      }
    }
    if (frame.at(-1) === "[Cancel] Allow once") break;
    assert.doesNotMatch(frame.at(-1)!, /Allow/);
    p.key("up"); p.key("pageDown"); p.key("pageDown");
  }
  assert.equal(lines.join("\n"), `Review?\n${details}`);
  p.key("down"); p.render(); p.key("confirm");
  assert.equal(await p.result, true);
});

test("framed pages preserve the exact patch, pin the title and never expose early approval", async () => {
  const diff = ("+  indented   \n-" + "x".repeat(29) + "   end\n").repeat(7);
  const { title, details } = patch({ type: "fileChange", id: "call", status: "inProgress",
    changes: [{ path: "file", kind: { type: "update" }, diff }] }, "/work")!;
  const p = prompt(details, "Allow once", title);
  Object.assign(p.terminal, { columns: 44, rows: 15 });
  const lines: string[] = [];
  for (let page = 1; ; page++) {
    assert.ok(page < 30);
    const frame = p.render();
    assert.equal(frame.length, 13);
    assert.match(frame[1], /Allow Codex/);
    assert.match(frame.at(-5)!, new RegExp(`Page ${page}/`));
    assert.match(frame.at(-4)!, /› Cancel/);
    for (const row of frame.slice(4, -5)) {
      if (/│ +│$/.test(row)) continue;
      const [, prefix, text] = row.match(/^  │  ([|:]) (.*)  │$/)!;
      if (prefix === "|") lines.push(text);
      else lines[lines.length - 1] += text;
    }
    if (frame.at(-3)!.includes("Allow once")) break;
    assert.match(frame.at(-2)!, /PgDn.*PgUp.*Esc/);
    p.key("down"); p.key("pageDown"); p.key("pageDown");
  }
  // Only the final slice of each JSON string can contain frame padding.
  assert.equal(lines.map(s => s.trimEnd()).join("\n"), details);
  p.key("down"); p.render(); p.key("confirm");
  assert.equal(await p.result, true);
});

test("page turns wait for render and preserve whitespace and long words exactly", async () => {
  const parts = ["a".repeat(16) + "  ", " " + "b".repeat(17), "tail"];
  const p = prompt(parts.join("") + "\n\nlast");
  Object.assign(p.terminal, { columns: 20, rows: 4 });
  assert.deepEqual(p.render().slice(0, 2), ["| Review?", "| " + parts[0]]);
  p.key("down");
  p.key("pageDown"); p.key("pageDown"); p.key("up");
  const middle = p.render();
  assert.deepEqual(middle.slice(0, 2), [": " + parts[1], ": tail"]);
  assert.doesNotMatch(middle.at(-1)!, /Allow/);
  p.key("pageDown");
  assert.deepEqual(p.render().slice(0, 2), ["| ", "| last"]);
  p.key("up"); p.render();
  p.key("pageUp"); p.render();
  p.key("pageDown");
  assert.equal(p.render().at(-1), "[Cancel] Allow once");
  p.key("down"); p.render(); p.key("confirm");
  assert.equal(await p.result, true);
});

test("tiny panes cannot grant and either resize restarts the review", async () => {
  const tiny = prompt();
  Object.assign(tiny.terminal, { columns: 1, rows: 1 });
  tiny.render(); tiny.key("down"); tiny.render(); tiny.key("confirm");
  assert.equal(await tiny.result, false);
  for (const resize of [{ columns: 20 }, { rows: 3 }]) {
    const p = prompt("line 1\nline 2\nline 3");
    Object.assign(p.terminal, { rows: 4 });
    p.render(); p.key("pageDown"); p.render(); p.key("down"); p.render();
    Object.assign(p.terminal, resize);
    assert.equal(p.render()[0], "| Review?");
    p.key("down"); p.render(); p.key("confirm");
    assert.equal(await p.result, false);
  }
  const stale = prompt();
  stale.render(); stale.key("up"); stale.render();
  stale.terminal.rows = 1;
  stale.key("confirm");
  assert.equal(await stale.result, false);
});

test("framed approvals are invalid after resize, even if the card stays the same width", async () => {
  for (const resize of [{ columns: 121 }, { rows: 25 }]) {
    const p = prompt();
    p.terminal.columns = 120;
    p.render(); p.key("down"); p.render();
    Object.assign(p.terminal, resize);
    assert.match(p.render().at(-4)!, /› Cancel/);
    p.key("confirm");
    assert.equal(await p.result, false);
  }
  for (const invalidate of [true, false]) {
    const p = prompt();
    p.render(); p.key("down"); p.render();
    if (invalidate) p.component.invalidate();
    else p.terminal.columns++;
    p.key("confirm");
    assert.equal(await p.result, false);
  }
});

test("a page rendered under another overlay cannot resume with an armed selection", async () => {
  const p = prompt("1\n2\n3\n4");
  p.terminal.rows = 13;
  p.render(); p.key("pageDown"); p.render(); p.key("down");
  p.component.focused = false;
  p.render();
  p.component.focused = true;
  p.key("pageDown");
  assert.match(p.render().at(-5)!, /Page 1\/2/);
  p.key("confirm");
  assert.equal(await p.result, false);
});

test("reported key repeats cannot page, select or confirm", async () => {
  const p = prompt("1\n2\n3\n4");
  p.terminal.rows = 13;
  p.render(); p.key("\x1b[6;1:2~");
  assert.match(p.render().at(-5)!, /Page 1\/2/);
  p.key("pageDown"); p.render(); p.key("\x1b[1;1:2B");
  assert.match(p.render().at(-4)!, /› Cancel/);
  p.key("down"); p.render(); p.key("\x1b[13;1:2u");
  assert.deepEqual(p.answers, []);
  p.key("cancel");
  assert.equal(await p.result, false);
});

test("abort, timeout and host disposal close the underlying dialog exactly once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const end of ["abort", "timeout", "dispose"]) {
    const p = prompt();
    p.render(); p.key("down"); p.render();
    t.mock.timers.tick(119_999);
    assert.deepEqual(p.answers, []);
    if (end === "abort") p.stop.abort();
    else if (end === "timeout") t.mock.timers.tick(1);
    else p.component.dispose();
    assert.equal(await p.result, false);
    assert.equal(getEventListeners(p.stop.signal, "abort").length, 0);
    p.key("confirm"); t.mock.timers.tick(120_000);
    assert.deepEqual(p.answers, [false]);
  }
});

test("an aborted review never opens later, even if the UI defers its factory", async () => {
  const stop = new AbortController();
  let open!: () => void;
  const answers: boolean[] = [];
  const ui: any = { custom(factory: Function) {
    open = () => factory({}, {}, {}, (ok: boolean) => answers.push(ok));
    return new Promise(() => {});
  } };
  const pending = review(ui, "Run?", "Details", "Run agent", stop.signal);
  stop.abort();
  assert.equal(await pending, false);
  open();
  assert.deepEqual(answers, [false]);
  assert.equal(await review(ui, "Run?", "Details", "Run agent", stop.signal), false);
});

test("failed UI, renderer and keyboard handlers deny instead of authorizing or hanging", async () => {
  const fail = () => { throw new Error("unavailable"); };
  for (const custom of [fail, async () => true, async () => undefined]) {
    assert.equal(await review({ custom } as any, "Run?", "Details", "Run agent", new AbortController().signal), false);
  }
  const p = prompt();
  p.theme.fg = fail;
  assert.deepEqual(p.render(), []);
  assert.equal(await p.result, false);
  const clipped = prompt();
  clipped.theme.style = () => "x".repeat(120);
  assert.deepEqual(clipped.render(), []);
  assert.equal(await clipped.result, false);
  const k = prompt();
  k.render(); k.keys.matches = fail; k.key("confirm");
  assert.equal(await k.result, false);
});
