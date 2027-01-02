import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRepeat, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

const CARD_WIDTH = 92;

// Never trim, even at a word break. Commands and patches always use fixed
// slices with distinct line starts and continuations, including across pages.
function wrap(text: string, width: number, literal: boolean) {
  const lines: string[] = [];
  for (let line of text.split("\n")) {
    // Directory names in first-use and catalog consent are data too. A
    // word break would hide spaces inside the quoted path in the padding.
    const directory = !literal && line.startsWith("Directory: ");
    let prefix = literal ? "| " : "";
    do {
      let part = sliceByColumn(line, 0, width - prefix.length, true);
      if (line && (!part || !line.startsWith(part))) throw new Error("Cannot display operation");
      if (!literal && part.length < line.length) {
        if (directory) {
          // Carry spaces onto the continuation, where they can't look like
          // the empty cell left by a double-width character that didn't fit.
          const end = part.search(/ +$/);
          if (end > 0) part = part.slice(0, end);
        } else {
          const space = part.lastIndexOf(" ");
          if (space > 0) part = part.slice(0, space + 1);
        }
      }
      lines.push(prefix + part);
      line = line.slice(part.length);
      prefix = literal || directory ? ": " : "";
    } while (line);
  }
  return lines;
}

function layout(columns: number, rows: number, title: string, details: string, literal: boolean) {
  const width = Math.min(CARD_WIDTH, columns - 4);
  const inner = width - 6; // border and two cells of padding on each side
  const heading = columns >= 44 ? wrap(title, inner, false) : [];
  // Two outside rows, two borders, a gap after the title, a rule and three controls.
  const size = rows - 9 - heading.length;
  if (!heading.length || size < 3) {
    const width = Math.min(columns, CARD_WIDTH);
    return { width, heading: [], size: rows - 2, lines: wrap(`${title}\n${details}`, width, literal) };
  }
  let lines = wrap(details, inner, literal);
  // Give consent paragraphs breathing room, but never add a page for spacing.
  if (!literal && lines.length < size) {
    const spaced = wrap(details.replaceAll("\n", "\n\n"), inner, false);
    if (spaced.length <= size) lines = spaced;
  }
  return { width, heading, size, lines };
}

function draw(theme: Theme, view: ReturnType<typeof layout>, page: number, pages: number,
  selected: boolean, accept: string, literal: boolean) {
  const { width, heading, size, lines } = view;
  const body = lines.slice(page * size, (page + 1) * size);
  const last = page + 1 === pages;
  const progress = pages > 1 ? `${page + 1}/${pages}` : "";
  const highlight = (s: string) => theme.style(s, { fg: "accent", bold: true, inverse: true });
  if (!heading.length) {
    const hint = last ? `↑↓ pick  Enter  Esc  ${progress}` : `PgUp/PgDn ${progress}  Esc cancel`;
    const actions = selected ? `Cancel ${highlight(`[${accept}]`)}` :
      `${highlight("[Cancel]")} ${last ? accept : "PgDn: more"}`;
    return [...body, theme.fg("muted", hint.slice(0, width)), actions];
  }

  const inner = width - 6;
  const border = (s: string) => theme.fg("border", s);
  const row = (s: string) => border("│") + theme.style(`  ${s}${" ".repeat(inner - visibleWidth(s))}  `,
    { bg: "customMessageBg" }) + border("│");
  const choice = (label: string, active: boolean) => active ? highlight(` › ${label} `) : theme.fg("text", `   ${label} `);
  const rule = progress ? `─ Page ${progress} ` : "";
  const hint = last ? `↑↓ choose   Enter confirm   Esc cancel${progress ? "   PgUp/PgDn" : ""}` :
    "PgDn next page   PgUp back   Esc cancel";
  const short = last ? `↑↓ choose  Enter  Esc${progress ? "  PgUp/PgDn" : ""}` : "PgDn next  PgUp back  Esc cancel";
  const frame = [border(`╭${"─".repeat(width - 2)}╮`),
    ...heading.map(s => row(theme.style(s, { fg: "accent", bold: true }))), row("")];
  for (const line of body) {
    frame.push(row(literal ? theme.fg("dim", line.slice(0, 2)) + theme.fg("text", line.slice(2)) : theme.fg("text", line)));
  }
  // Keep the controls stationary when the final page is shorter.
  if (pages > 1) {
    for (let i = body.length; i < size; i++) frame.push(row(""));
  }
  frame.push(border(`├${rule.padEnd(width - 2, "─")}┤`),
    row(choice("Cancel", !selected)), row(last ? choice(accept, selected) : ""),
    row(theme.fg("muted", hint.length <= inner ? hint : short)), border(`╰${"─".repeat(width - 2)}╯`));
  return frame;
}

// Pi 1.12 draws an unfocused editor's fake cursor even with the hardware
// cursor hidden. Cover the viewport with the overlay, not just the card.
// Pi fills the remainder of each overlay row, including empty rows.
function center(frame: string[], width: number, columns: number, rows: number) {
  // Pi defensively clips overlays after render(). Never authorize a clipped frame.
  if (frame.length > rows || frame.some(line => visibleWidth(line) > width)) throw new Error("Review overflow");
  const left = " ".repeat(Math.floor((columns - width) / 2));
  const top = Math.floor((rows - frame.length) / 2);
  const screen = Array<string>(rows).fill("");
  for (const [i, line] of frame.entries()) screen[top + i] = left + line;
  return screen;
}

export async function review(ui: ExtensionContext["ui"], title: string, details: string,
  accept: "Run agent" | "Allow once" | "Read models" | "Use tier", signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || !title || !details) return false;
  const literal = accept === "Allow once";
  let done: ((ok: boolean) => void) | undefined, answer: boolean | undefined;
  // Always close Pi's actual overlay. Also release the caller if the UI fails
  // to start the factory or settle its promise during teardown.
  let deny!: () => void;
  const cancelled = new Promise<false>(resolve => { deny = () => resolve(false); });
  function finish(ok: boolean) {
    if (answer !== undefined) return;
    answer = ok;
    try { done?.(ok); } catch { answer = false; deny(); }
  }
  function cancel() { deny(); finish(false); }
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 120_000);
  try {
    const dialog = ui.custom<boolean>((tui, theme, keys, complete) => {
      done = complete;
      if (answer !== undefined) complete(false); // cancelled before factory ran
      let view: ReturnType<typeof layout> | undefined;
      let columns = 0, rows = 0, page = 0, pages = 0;
      let selected = false, painted = false, focused = true;
      return {
        capturesViewportInput: true,
        get focused() { return focused; },
        set focused(value: boolean) {
          // Pi also renders overlays behind other prompts. Those paints don't count.
          focused = value;
          painted = false;
          selected = false;
          page = 0;
        },
        dispose() { finish(false); },
        invalidate() { painted = false; },
        render(width: number) {
          painted = false;
          try {
            if (answer !== undefined) return [];
            if (width !== columns || rows !== tui.terminal.rows) {
              columns = width;
              rows = tui.terminal.rows;
              page = 0;
              selected = false;
              view = undefined;
            }
            if (width < 20 || rows < 3) {
              const hint = "Esc or resize (20x3)".slice(0, width);
              return rows > 0 ? center([hint], hint.length, columns, rows) : [];
            }
            view ??= layout(columns, rows, title, details, literal);
            pages = Math.ceil(view.lines.length / view.size);
            const frame = draw(theme, view, page, pages, selected, accept, literal);
            const screen = center(frame, view.width, columns, rows);
            painted = focused && columns === tui.terminal.columns;
            return screen;
          } catch { cancel(); return []; }
        },
        handleInput(data: string) {
          try {
            if (answer !== undefined) return;
            if (keys.matches(data, "tui.select.cancel")) return cancel();
            if (isKeyRepeat(data)) return;
            // Pi coalesces renders. Don't let queued keystrokes skip a page
            // or confirm a choice that hasn't appeared at the current size.
            const current = painted && columns === tui.terminal.columns && rows === tui.terminal.rows;
            if (keys.matches(data, "tui.select.confirm")) return finish(current && selected && page + 1 === pages);
            if (!current) return;
            if (keys.matches(data, "tui.select.pageDown") && page + 1 < pages) page++;
            else if (keys.matches(data, "tui.select.pageUp") && page) { page--; selected = false; }
            else if (page + 1 === pages && (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down"))) selected = !selected;
            else return;
            painted = false;
            tui.requestRender();
          } catch { cancel(); }
        },
      };
    }, { overlay: true, overlayOptions: { width: "100%" }, blocked: { kind: "permission", message: title } });
    const result = await Promise.race([dialog, cancelled]);
    return result === true && answer === true && !signal.aborted;
  } catch { return false; }
  finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    finish(false);
  }
}
