#!/usr/bin/env node
// Run from any directory. Only --live sends a model prompt or connects to Exa.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--live')) {
  console.error('Usage: pi-check [--live]  (--live uses one model prompt and authenticated Exa search/fetch)');
  process.exit(args[0] === '--help' ? 0 : 2);
}
const repo = resolve(import.meta.dirname, '../..');
const home = join(homedir(), '.pi/agent');
const extensions = join(repo, 'pi/picosystem');
const probe = join(import.meta.dirname, 'probe.ts');
const mock = join(extensions, 'delegate/test/fixtures/mock-provider.ts');
const packages = ['pdf-reader', 'split-editor', 'footer', 'threads', 'harness', 'notifi', 'delegate', 'jobs', 'woke', 'browse', 'dev-memory'];
const bare = ['immortalize', 'tmux-sessionizer'];
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pi-check-')));
const agent = join(scratch, 'agent');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const env = { ...process.env, PI_OFFLINE: '1', PI_SUBAGENT: '', npm_config_offline: 'true',
  XDG_CACHE_HOME: join(scratch, 'cache') }; // Extension startup can evict old PDF artifacts.
delete env.PI_CODING_AGENT_DIR;
delete env.PI_CODING_AGENT_SESSION_DIR;
const run = (cmd, argv, opts) => execFileSync(cmd, argv, {
  env, cwd: scratch, timeout: 90_000, encoding: 'utf8', stdio: 'pipe', ...opts,
});
const missing = names => names.filter(name => {
  try { run('/bin/sh', ['-c', 'command -v "$1"', 'check', name]); return false; } catch { return true; }
});
let failed = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`PASS  ${label}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${label}: ${err.message}\n${err.stdout ?? ''}`.trimEnd());
  }
}

function links() {
  for (const [target, source] of Object.entries({
    'settings.json': 'config/settings.json', 'mcp.json': 'config/mcp.json',
    'keybindings.json': 'config/keybindings.json', 'AGENTS.md': 'config/global.md',
    themes: 'themes', prompts: 'prompts', 'extensions/split-editor.json': 'config/split-editor.json',
    ...Object.fromEntries(bare.map(name => [`extensions/${name}`, `picosystem/${name}`])),
  })) assert.equal(realpathSync(join(home, target)), realpathSync(join(repo, 'pi', source)), target);
}

// Ask the running CLI for its package location (brew can wrap the actual binary).
function discover(settings) {
  mkdirSync(agent);
  const paths = settings.packages;
  const pathOf = p => realpathSync(resolve(p.replace(/^~\//, homedir() + '/')));
  assert.deepEqual(paths.map(pathOf).sort(), packages.map(p => join(extensions, p)).sort(), 'unexpected package selection');
  for (const name of ['AGENTS.md', 'extensions', 'themes', 'keybindings.json', 'prompts']) {
    symlinkSync(join(home, name), join(agent, name));
  }
  // Compact a tiny transcript instead of generating 20k tokens. Never symlink mutable settings/auth.
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ ...settings, packages: paths, compaction: { keepRecentTokens: 8 } }));
  writeFileSync(join(scratch, 'notifi'), '#!/bin/sh\necho "$@" >> "$PI_CHECK_LOG"\necho visible\n', { mode: 0o700 });
  env.PI_CHECK_LOG = join(scratch, 'notifications');
  env.PATH = `${scratch}:${env.PATH}`;
  const output = run('pi', ['--mode', 'rpc', ...offline, '-e', probe], { input: '' });
  assert.doesNotMatch(output, /extension_error/);
  return json(join(scratch, 'host.json'));
}
const offline = ['--offline', '--no-approve', '--no-mcp', '--no-session', '--agent-dir', agent, '-e', mock, '--model', 'subagent-test/mock'];

function schemas(dir, settings) {
  const { Value } = createRequire(join(dir, 'package.json'))('typebox/value');
  for (const [name, data] of Object.entries({ settings, mcp: json(join(home, 'mcp.json')),
    keybindings: json(join(home, 'keybindings.json')), theme: json(join(home, `themes/${settings.theme}.json`)) })) {
    const schema = json(join(dir, 'schemas', `${name}.schema.json`));
    if (name === 'settings') {
      schema.properties.subagents = { type: 'object', additionalProperties: false, required: ['concurrency'],
        properties: { concurrency: { const: 32 }, inactivityTimeout: { type: 'number', exclusiveMinimum: 0 },
          retentionDays: { type: 'integer', minimum: 0 } } };
      assert.ok(data.subagents, 'missing subagents settings');
      const capacity = { type: 'integer', minimum: 1 };
      schema.properties.threads = { type: 'object', additionalProperties: false, required: ['capacity'],
        properties: { capacity, global: capacity, workers: capacity } };
    }
    if (name === 'settings' || name === 'keybindings') schema.additionalProperties = false;
    const errors = [...Value.Errors(schema, data)];
    if (errors.length) throw new Error(`${name}: ${JSON.stringify(errors)}`);
  }
  const exa = json(join(home, 'mcp.json')).mcpServers.exa;
  assert.equal(exa.url, 'https://mcp.exa.ai/mcp?login');
  assert.notEqual(exa.enabled, false);
  for (const tool of ['web_search_exa', 'web_fetch_exa']) assert.equal(exa.toolExposure[tool], 'direct');
}

function types(dir) {
  const dev = join(extensions, 'delegate/node_modules');
  if (!existsSync(join(dev, '.bin/tsc'))) throw new Error('run npm ci --ignore-scripts in pi/picosystem/delegate');
  // Compile every active entry against the host, not just the package-lock versions.
  const paths = { '@earendil-works/pi-coding-agent': [dir] };
  const req = createRequire(join(dir, 'package.json'));
  for (const peer of ['@earendil-works/pi-ai', '@earendil-works/pi-tui', '@earendil-works/pi-agent-core', 'typebox']) {
    paths[peer] = req.resolve.paths(peer).map(base => join(base, peer)).filter(existsSync);
    assert.ok(paths[peer].length, `cannot locate host peer ${peer}`);
  }
  writeFileSync(join(scratch, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', strict: true,
      noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, types: ['node'], typeRoots: [join(dev, '@types')], paths },
    files: [probe, join(extensions, 'delegate/src/git.ts'), join(extensions, 'delegate/src/worker-selection.ts'),
      join(extensions, 'threads/side-run.ts'), ...[...packages, ...bare].map(name => join(extensions, name, 'index.ts'))],
  }));
  run(join(dev, '.bin/tsc'), ['-p', scratch]);
}

async function session() {
  const { RpcClient } = await import(env.PI_SDK);
  // The dev-memory extension may read local notes even in offline mode.
  const testHome = join(scratch, 'home');
  mkdirSync(testHome);
  symlinkSync(repo, join(testHome, 'dotfiles'));
  const client = new RpcClient({ cwd: scratch, env: { ...env, HOME: testHome }, args: offline, cliPath: env.PI_TEST_CLI });
  mkdirSync(join(agent, 'agents'));
  writeFileSync(join(agent, 'agents/mock.md'), `---
name: mock
description: Offline worker
tools: read
extensions: [${JSON.stringify(mock)}]
---
Offline worker
`);
  const errors = [];
  const notices = [];
  client.onEvent(e => {
    if (e.method === 'notify') notices.push(e.message);
    if (e.type === 'extension_error' || (e.method === 'notify' && e.notifyType !== 'info')) errors.push(e);
  });
  try {
    await client.start();
    const commands = (await client.getCommands()).map(c => c.name);
    for (const name of ['immortalize', 'pdf-index', 'pdf-tools', 'subagents', 'jobs', 'threads', 'harness', 'fast', 'side', 'sides', 'notifi', 'woke']) assert.ok(commands.includes(name), name);
    assert.deepEqual(commands.filter(c => c.startsWith('skill:')).sort(), [
      'skill:cpp-base', 'skill:dev-memory', 'skill:handoff',
      'skill:release-readiness', 'skill:repo-docs', 'skill:review',
      'skill:save-idea', 'skill:ship', 'skill:skel',
    ]);
    const before = await client.getState();
    assert.equal(before.model.provider, 'subagent-test');
    assert.ok(!before.sessionFile);
    await client.promptAndWait('/skill:handoff scope-check');
    assert.match(await client.getLastAssistantText(), /<\/skill>\s+scope-check$/);
    assert.equal(await client.prompt('/immortalize check'), 'handled');
    const saved = await client.getState();
    assert.equal(saved.sessionId, before.sessionId);
    assert.equal(saved.sessionName, 'check');
    assert.ok(saved.sessionFile.startsWith(agent + '/'));
    await client.promptAndWait('after-save');
    assert.match(await client.getLastAssistantText(), /scope-check \| after-save/);
    assert.match((await client.compact()).summary, /scope-check/);
    const entries = readFileSync(saved.sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(entries.some(e => e.type === 'compaction'));
    await client.promptAndWait('ERROR');
    // Two settlements (parent, then worker delivery) must produce just one notification.
    await client.newSession();
    await client.promptAndWait('IDLE');
    await client.waitForIdle(15_000);
    assert.match(await client.getLastAssistantText(), /Echo: WAIT/);
    await client.newSession();
    await client.promptAndWait('JOB');
    assert.match(await client.getLastAssistantText(), /Started job smoke/);
    // Abort another agent turn (Esc) without cancelling the shell job.
    const interrupted = client.waitForIdle(10_000);
    await client.prompt('HANG');
    await client.abort();
    await interrupted;
    await client.prompt('/jobs');
    assert.match(notices.at(-1), /smoke · running/);
    await client.prompt('/woke');
    assert.match(notices.at(-1), /keeping the computer awake/);
    const settled = client.waitForIdle(10_000);
    writeFileSync(join(scratch, 'job-release'), '');
    await settled;
    assert.match(await client.getLastAssistantText(), /job smoke · completed .*exit 0[\s\S]*job output/);
    await client.prompt('/woke');
    assert.match(notices.at(-1), /normal sleep allowed/);
    assert.deepEqual(errors, []);
    assert.doesNotMatch(client.getStderr(), /extension (?:error|failed)|failed to load|invalid settings/i);
  } finally { await client.stop(); }
  const log = readFileSync(env.PI_CHECK_LOG, 'utf8');
  assert.deepEqual([...log.matchAll(/--event (\w+)/g)].map(m => m[1]), ['finished', 'finished', 'finished', 'error', 'finished', 'finished']);
  assert.match(log, /dismiss --app pi\s*$/);
}

async function liveExa() {
  // Run the web tools in the real agent dir so Pi owns OAuth refresh and locking.
  // Never copy or symlink credentials into the temporary test agent.
  const { parseFrontmatter } = await import(env.PI_SDK);
  const { frontmatter } = parseFrontmatter(readFileSync(join(extensions, 'delegate/agents/web.md'), 'utf8'));
  const output = run('pi', ['--no-approve', '--no-session', '-ne', '-e', 'builtin:mcp', '-e', mock,
    '--tools', frontmatter.tools.join(','), '--model', 'subagent-test/mock', '--thinking', 'high', '-p', 'RESEARCH']);
  assert.equal(output.trim(), 'subagent-test/mock:high mcp__exa__web_fetch_exa,mcp__exa__web_search_exa');
}

async function main() {
  await check('installation links', links);
  const settings = json(join(home, 'settings.json'));
  const provider = settings.defaultProvider;
  const model = settings.defaultModel;
  await check('runtime commands', () => {
    const required = ['pi', 'npm', 'git', 'python3', 'dev-sync', 'mem', 'idea', 'pgrep', 'rg', 'fd', 'tmux', 'tmux-sessionizer', 'notifi', 'fzf', json(join(home, 'extensions/split-editor.json')).editor];
    const mac = process.platform === 'darwin';
    console.log(`SKIP  ${mac ? 'Linux systemd/Hyprland' : 'macOS caffeinate'} (other platform)`);
    assert.deepEqual(missing([...required, mac ? 'caffeinate' : 'systemd-inhibit']), []);
  });
  await check('PDF tools: Poppler, qpdf', () => {
    const absent = missing(['pdfinfo', 'pdftotext', 'pdftoppm', 'qpdf']);
    if (absent.length) throw new Error(`missing ${absent.join(', ')} (install poppler and qpdf)`);
    for (const cmd of ['pdfinfo', 'pdftotext', 'pdftoppm']) run(cmd, ['-v']);
    run('qpdf', ['--json-help']);
  });
  try {
    if (!/^eng$/m.test(run('tesseract', ['--list-langs']))) console.warn('WARN  optional OCR: English data missing');
  } catch { console.warn('WARN  optional OCR: tesseract unavailable'); }
  if (missing(['pdfimages']).length) console.warn('WARN  optional embedded images: no pdfimages');
  await check(`${provider}/${model} in local model catalog`, () => {
    const models = run('pi', ['--offline', '--list-models', model]);
    assert.ok(models.split('\n').some(line => { const [p, m] = line.trim().split(/\s+/); return p === provider && m === model; }), models);
  });
  const host = discover(settings);
  env.PI_SDK = pathToFileURL(join(host.dir, 'dist/index.js')).href;
  env.PI_TEST_CLI = join(host.dir, json(join(host.dir, 'package.json')).bin.pi);
  console.log(`Pi ${run('pi', ['--version']).trim()} · Node ${process.version}`);
  await check('installed schemas and recognized settings', () => schemas(host.dir, settings));
  if (settings.defaultThinkingLevel !== 'medium' || provider !== 'openai-codex' || model !== 'gpt-6.3-astra') {
    console.warn('WARN  defaults differ from openai-codex/gpt-6.3-astra at medium');
  }
  await check('hybrid tools and extensions', () => {
    for (const name of ['read', 'bash', 'edit', 'write', 'codemode', 'pdf_inspect', 'pdf_search', 'pdf_read', 'pdf_render', 'job', 'subagent', 'subagent_cancel', 'subagent_continue', 'subagent_wait',
      'thread_create', 'thread_start', 'thread_status', 'thread_block', 'thread_send', 'thread_pause', 'thread_resume', 'thread_cancel', 'thread_takeover', 'thread_complete', 'thread_handoff']) {
      assert.ok(host.tools.includes(name), `missing ${name}`);
    }
  });
  await check('fullscreen scroll, selection, copy and fuzzy picker', () => assert.ifError(host.browseError));
  await check('extension types against installed Pi', () => types(host.dir));
  await check('RPC: handoff, ephemeral → saved session, compaction, jobs, sleep and notifications', session);
  for (const name of [...packages, 'immortalize']) {
    const cwd = join(extensions, name);
    const scripts = json(join(cwd, 'package.json')).scripts;
    if (!scripts?.test) continue;
    await check(name, () => {
      if (scripts.typecheck) {
        if (!existsSync(join(cwd, 'node_modules/.bin/tsc'))) throw new Error(`run npm ci --ignore-scripts in ${cwd}`);
        run('npm', ['run', 'typecheck'], { cwd });
      }
      // npm test would shadow the installed pi with node_modules/.bin/pi.
      if (name === 'delegate') run('node', ['--test', 'test/*.test.ts'], { cwd });
      // Over 40 Threads cases boot multiple real Pis on fresh tmux servers.
      else if (name === 'threads') run('npm', ['test'], { cwd, timeout: 360_000 });
      else run('npm', ['test'], { cwd });
    });
  }
  if (!args.length) return console.log('SKIP  live provider and Exa (use --live)');
  await check('live provider', () => {
    assert.equal(provider, 'openai-codex', 'refusing a live check on a different provider');
    const reply = run('pi', ['-ne', '-nc', '-ns', '-np', '-nt', '--no-session', '--no-approve', '--model', `${provider}/${model}`, '-p', 'Reply with exactly OK.']);
    assert.equal(reply.trim(), 'OK');
  });
  await check('live Exa: web profile search and fetch', liveExa);
}

try { await main(); }
catch (err) { console.error('FAIL ', err.message); failed++; }
finally { rmSync(scratch, { recursive: true, force: true }); }
process.exitCode = failed ? 1 : 0;
