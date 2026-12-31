// One dashboard reading, no model call. Unlike the footer, admission needs
// the plan and window durations and must distinguish null from stale data.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const FIVE_HOURS = 5 * 3600;
const WEEK = 7 * 24 * 3600;

export function quota(payload) {
  const { primary_window: first, secondary_window: second } = payload?.rate_limit ?? {};
  const weeklyOnly = ['pro', 'prolite'].includes(payload?.plan_type) &&
    first?.limit_window_seconds === WEEK && second === null;
  const sample = {};
  for (const window of weeklyOnly ? [first] : [first, second]) {
    const seconds = window?.limit_window_seconds;
    if (seconds !== FIVE_HOURS && seconds !== WEEK) return;
    const name = seconds === WEEK ? 'weekly' : 'five_hour';
    const percentUsed = window.used_percent;
    const reset = window.reset_at ?? window.resets_at;
    if (sample[name] || !Number.isFinite(percentUsed) || percentUsed < 0 || percentUsed > 100 ||
        !Number.isFinite(reset)) return;
    const date = new Date(reset * 1000);
    if (!(date.getTime() > Date.now())) return;
    sample[name] = { percentUsed, reset: date };
  }
  return sample;
}

async function readUsage() {
  if (process.env.PI_OFFLINE) return;
  const install = `${homedir()}/.pi/agent/install`;
  const version = readFileSync(`${install}/current-version`, 'utf8').trim();
  const { readStoredCredential } = await import(
    `${install}/releases/${version}/node_modules/@earendil-works/pi-coding-agent/dist/index.js`
  );
  // The token can expire during a five-hour wait. Let the same host CLI as
  // the session adapter renew it, then reread the credential for that account.
  let auth = readStoredCredential('openai-codex');
  if (auth?.type !== 'oauth' || typeof auth.accountId !== 'string' || !auth.accountId.trim()) return;
  const accountId = auth.accountId;
  if (!(auth.expires > Date.now() + 60_000)) {
    execFileSync('pi', ['auth', 'print-bearer-token', '--provider', 'openai-codex',
      '--min-expiry', '1m'], { stdio: 'ignore', timeout: 8000 });
    auth = readStoredCredential('openai-codex');
  }
  if (auth?.type !== 'oauth' || auth.accountId !== accountId || !(auth.expires > Date.now()) ||
      typeof auth.access !== 'string' || !auth.access.trim()) return;
  const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers: {
      Authorization: `Bearer ${auth.access}`,
      'ChatGPT-Account-Id': accountId,
      'User-Agent': 'codex-cli',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (response.ok) return quota(await response.json());
}

if (import.meta.main) {
  // Keep credentials and provider errors out of the runner log.
  const sample = await readUsage().catch(() => undefined);
  if (sample) console.log(JSON.stringify(sample));
  else process.exitCode = 1;
}
