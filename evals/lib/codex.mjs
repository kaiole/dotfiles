// One fresh dashboard reading through the same code as Pi's footer. No model call.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { watchCodexUsage } from '../../pi/picosystem/footer/usage.ts';

const install = `${homedir()}/.pi/agent/install`;
const version = readFileSync(`${install}/current-version`, 'utf8').trim();
const { readStoredCredential } = await import(
  `${install}/releases/${version}/node_modules/@earendil-works/pi-coding-agent/dist/index.js`
);

// The token can expire during a five-hour wait. Let the host CLI renew it;
// the footer itself deliberately never refreshes credentials.
const auth = readStoredCredential('openai-codex');
if (auth?.type === 'oauth' && !(auth.expires > Date.now() + 60_000)) {
  execFileSync('pi', ['auth', 'print-bearer-token', '--provider', 'openai-codex',
    '--min-expiry', '1m'], { stdio: 'ignore', timeout: 8000 });
}

// There is no Pi session to subscribe to. Only accept a complete snapshot.
process.exitCode = 1;
watchCodexUsage({ on: () => () => {} }, readStoredCredential, ({ primary, secondary }) => {
  if (!primary || !secondary) return;
  console.log(JSON.stringify({ five_hour: primary, weekly: secondary }));
  process.exitCode = 0;
});
