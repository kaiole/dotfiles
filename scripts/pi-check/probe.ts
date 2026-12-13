// Loaded by the installed CLI in a temporary working directory. No real
// terminal writes or clipboard access: only the terminal boundary is fake.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { getPackageDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { TuiAltScreen, type Terminal } from '@earendil-works/pi-tui';
import { Viewport } from '../../pi/picosystem/browse/viewport.ts';

async function browse() {
  const terminal: Terminal = {
    columns: 60, rows: 3, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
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
    await view.copySelection();
    assert.equal(copied, 'sec');
    view.clearSelection();
    assert.equal(tui.hasActiveSelection(), false);
  } finally { tui.stop(); }
}

export default function (pi: ExtensionAPI) {
  pi.on('session_start', async () => {
    const host = { dir: getPackageDir(), tools: pi.getActiveTools() };
    const browseError = await browse().catch(error => String(error));
    writeFileSync('host.json', JSON.stringify({ ...host, browseError }));
  });
}
