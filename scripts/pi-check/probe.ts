// Loaded by the installed CLI in a temporary working directory. No real
// terminal writes or clipboard access: only the terminal boundary is fake.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { getPackageDir, type ExtensionAPI, type Theme } from '@earendil-works/pi-coding-agent';
import { getKeybindings, TuiAltScreen, visibleWidth, type Terminal } from '@earendil-works/pi-tui';
import { Doc } from '../../pi/picosystem/browse/motions.ts';
import { linePicker } from '../../pi/picosystem/browse/picker.ts';
import { Viewport } from '../../pi/picosystem/browse/viewport.ts';

async function browse(theme: Theme) {
  let input!: (data: string) => void;
  const terminal: Terminal = {
    columns: 60, rows: 3, kittyProtocolActive: false,
    start(send) { input = send; }, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  let copied = '';
  const tui = new TuiAltScreen(terminal, false, undefined, {
    copySelection: async text => { copied = text; return true; },
  });
  const lines = ['first', 'second', 'third', 'fourth'];
  tui.addChild({ render: () => lines, invalidate() {} });
  tui.start();
  try {
    const view = Viewport.of(tui);
    assert.ok(view, 'fullscreen viewport unavailable');
    view.renderNow();
    assert.deepEqual(view.lines(), lines);
    view.scrollTo(0, false);
    view.select(1, 0, 1, 3);
    view.renderNow();
    assert.equal(view.top, 0);
    assert.equal(view.following, false);
    await tui.copyActiveSelectionToClipboard();
    assert.equal(copied, 'sec');
    view.clearSelection();
    assert.equal(tui.hasActiveSelection(), false);
    await view.copyText('word ');
    assert.equal(copied, 'word ');

    // Use the host's real Input, fuzzy ranking and overlay focus handling.
    const doc = new Doc(['中', 'abc', '', 'a b c', 'about cats'], visibleWidth);
    const choices: (number | undefined)[] = [];
    const open = () => {
      const picker = linePicker(doc, tui, theme, getKeybindings(), row => {
        choices.push(row);
        overlay.hide();
      });
      const overlay = tui.showOverlay(picker, { width: '100%' });
      view.renderNow();
      assert.equal(view.focused(), picker);
      for (const key of 'abc') input(key);
      assert.ok(picker.render(12).every(line => visibleWidth(line) <= 12));
    };
    open();
    input('\r');
    assert.deepEqual(choices, [1]); // contiguous match beats more recent rows
    open();
    input('\x1b[B');
    input('\r');
    assert.deepEqual(choices, [1, 3]);
    open();
    input('z');
    input('\r');
    assert.ok(view.hasOverlay()); // no match
    input('\x1b');
    assert.deepEqual(choices, [1, 3, undefined]);
    assert.equal(view.hasOverlay(), false);
  } finally { tui.stop(); }
}

export default function (pi: ExtensionAPI) {
  pi.on('session_start', async (_event, ctx) => {
    const host = { dir: getPackageDir(), tools: pi.getActiveTools() };
    const browseError = await browse(ctx.ui.theme).catch(error => String(error));
    writeFileSync('host.json', JSON.stringify({ ...host, browseError }));
  });
}
