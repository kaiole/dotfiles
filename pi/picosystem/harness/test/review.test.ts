import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { patch } from "../patch.ts";
import { review } from "../review.ts";

function prompt(details = "Operation", accept: Parameters<typeof review>[3] = "Allow once") {
  const stop = new AbortController();
  const terminal = { columns: 80, rows: 24 };
  const tui = { terminal, requestRender() {} };
  const theme = { fg: (_role: string, text: string) => text };
  const keys = { matches: (data: string, id: string) => id === `tui.select.${data}` };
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
  const result = review(ui, "Review?", details, accept, stop.signal);
  function render() {
    const lines: string[] = component.render(terminal.columns);
    assert.ok(lines.length <= terminal.rows && lines.every(s => s.length <= terminal.columns));
    return lines;
  }
  function key(data: string) { component.handleInput(data); }
  return { stop, terminal, theme, keys, answers, result, render, key, options, component };
}

test("a visible permission overlay defaults to cancel and requires an explicit, rendered selection", async () => {
  for (const end of ["default", "cancel", "queued", "confirm"]) {
    const p = prompt("Run in /local?", "Run agent");
    assert.equal(p.options.overlay, true);
    assert.equal(p.options.blocked.kind, "permission");
    assert.equal(p.component.capturesViewportInput, true);
    assert.match(p.render().at(-1)!, /\[Cancel\] Run agent/);
    if (end !== "default") p.key("down");
    if (end === "cancel" || end === "confirm") assert.match(p.render().at(-1)!, /\[Run agent\]/);
    p.key(end === "cancel" ? "cancel" : "confirm");
    assert.equal(await p.result, end === "confirm");
    p.stop.abort();
    assert.deepEqual(p.answers, [end === "confirm"]);
  }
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
  const k = prompt();
  k.render(); k.keys.matches = fail; k.key("confirm");
  assert.equal(await k.result, false);
});
