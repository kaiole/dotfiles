import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Word wrapping trims spaces, including inside quoted commands. Preserve each
// slice verbatim and distinguish line starts from continuations and controls.
function wrap(text: string, width: number, slice: typeof import("@earendil-works/pi-tui").sliceByColumn) {
  const lines: string[] = [];
  for (let line of text.split("\n")) {
    let prefix = "| ";
    do {
      const part = slice(line, 0, width - 2, true);
      if (line && !part) throw new Error("Cannot display operation");
      lines.push(prefix + part);
      line = line.slice(part.length);
      prefix = ": ";
    } while (line);
  }
  return lines;
}

export async function review(ui: ExtensionContext["ui"], title: string, details: string,
  accept: "Run agent" | "Allow once" | "Read models" | "Use tier", signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || !title || !details) return false;
  const text = `${title}\n${details}`;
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
    // The adapters already restrict commands to ASCII; directory names can be wide.
    const slice = /[^ -~\n]/.test(text) ? (await import("@earendil-works/pi-tui")).sliceByColumn :
      (line: string, start: number, width: number) => line.slice(start, start + width);
    if (answer !== undefined) return false;
    const dialog = ui.custom<boolean>((tui, theme, keys, complete) => {
      done = complete;
      if (answer !== undefined) complete(false); // cancelled before factory ran
      let lines: string[] = [], columns = 0, rows = 0, page = 0, pages = 0;
      let selected = false, painted = false;
      return {
        capturesViewportInput: true,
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
              lines = [];
            }
            if (width < 20 || rows < 3) return rows > 0 ? ["Resize (20x3) or Esc".slice(0, width)] : [];
            if (!lines.length) lines = wrap(text, width, slice);
            const size = rows - 2;
            pages = Math.ceil(lines.length / size);
            const last = page + 1 === pages;
            const actions = last ? (selected ? ` Cancel [${accept}]` : `[Cancel] ${accept}`) : "[Cancel]  PgDn: more";
            const progress = pages > 1 ? `PgUp/PgDn ${page + 1}/${pages}` : "";
            const hint = last ? `↑↓ pick  Enter  Esc  ${progress}` : `${progress}  Esc cancel`;
            const frame = [...lines.slice(page * size, (page + 1) * size),
              theme.fg("dim", hint.slice(0, width)), theme.fg("accent", actions.length > width ? actions.trimStart() : actions)];
            painted = true;
            return frame;
          } catch { cancel(); return []; }
        },
        handleInput(data: string) {
          try {
            if (answer !== undefined) return;
            if (keys.matches(data, "tui.select.cancel")) return cancel();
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
