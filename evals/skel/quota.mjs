// One fresh dashboard reading through the same code as Pi's footer. No model call.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { watchCodexUsage } from '../../pi/picosystem/footer/usage.ts';

const install = `${homedir()}/.pi/agent/install`;
const version = readFileSync(`${install}/current-version`, 'utf8').trim();
const { readStoredCredential } = await import(
  `${install}/releases/${version}/node_modules/@earendil-works/pi-coding-agent/dist/index.js`
);

// There is no Pi session to subscribe to. Only accept a complete snapshot.
process.exitCode = 1;
watchCodexUsage({ on: () => () => {} }, readStoredCredential, ({ primary, secondary }) => {
  if (!primary || !secondary) return;
  console.log(JSON.stringify({ five_hour: primary, weekly: secondary }));
  process.exitCode = 0;
});
