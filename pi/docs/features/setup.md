# Defaults, commands and tools

[Settings](../../config/settings.json) select Codex GPT-6.3 Astra with medium
thinking (adjust manually), native compaction with per-model token reserves,
the default tools plus codemode, fullscreen mode and the `palette` theme.
Change colors in the [palette template](../../../theme/templates/pi/themes/palette.json)
via the [theme guide](../../../theme/AGENTS.md).

Direct Markdown children of [prompts/](../../prompts/) become slash commands.
[`/go [task or context]`](../../prompts/go.md) requests independent execution
through verification, using the agreed task if omitted. It allows branches
and commits as appropriate, not pushing or merging.

List individual skill directories in settings; never discover the whole tree.
See [agent instructions and skill exposure](../../../docs/features/agents.md)
for commands and the split between Pi and Claude Code.

## Native agents

Use [native agents](../../picosystem/harness/README.md) with
`/model harness/codex`, `/model harness/claude` or
`/model harness/antigravity`. Optional official CLIs handle sign-in,
permissions and tools independently. No change to the default provider.
Use `/harness` for status and `/harness reset` to start a new native history.
For [native Codex](../../picosystem/harness/README.md#codex-controls),
**Shift+Tab** cycles effort, asking to read models if the choices aren't
known. Use `/fast on` to request Fast (may cost more), `/fast off` for Standard,
or `/harness settings` to choose the model, effort and speed together. These
controls do not configure the regular `openai-codex` provider. Look for
`(CDX)` in the [footer](terminal.md#footer-and-usage); `󱐋` marks Fast.

## Exa sign-in

Of Exa's tools, the [native MCP configuration](../../config/mcp.json) exposes
only search and fetch, both directly and through codemode. Once per Linux or
macOS machine, run `pi mcp login exa`, approve in the browser and check
`pi mcp list`.
Restart or [reload safely](../../AGENTS.md) after switching from anonymous
access. Pi and [web workers](../../picosystem/delegate/agents/web.md) share
`~/.pi/agent/mcp-auth.json`; **never sync it**. [Exa](https://docs.exa.ai/reference/exa-mcp)
is rate-limited. If unavailable, the parent can retrieve public primary
sources directly over HTTP.

## Roblox Studio

On macOS the same MCP configuration defines `roblox` for codemode only,
disabled by default. Turn on Studio MCP, then in Pi choose `/mcp` →
`roblox` → **Enable in this project**.

## Loading extensions

Prefer packages: create `picosystem/<name>/index.ts` and a `package.json`
with `"pi": { "extensions": ["./index.ts"] }` and Pi peer dependencies
([example](../../picosystem/browse/package.json)). Register the package in
[settings](../../config/settings.json) and the [pi-check inventory](../../../scripts/pi-check/pi-check.mjs).
The check also asserts the exact set of skill commands.
[Interactive threads](../../picosystem/threads/README.md#enable-and-start)
are enabled with three executing children and a separate
[headless worker limit](../../picosystem/threads/README.md#headless-workers)
of 32 per tree. Start a fresh Pi in tmux.
Leave the reserved `_pi_threads` session to Pi; use `/threads pick` to visit.

[Install](../../../scripts/install) links configuration and resources under
`~/.pi/agent/`. Only `immortalize` and `tmux-sessionizer` load as bare
extensions via `extensions/`; `extensions/split-editor.json` configures a
package. [Verify](#verify) discovery and host compatibility
with `pi-check` after adding resources or upgrading Pi.

## Verify

Tested with Pi 1.12.0. Use the Node.js distribution (Node 22.19+), npm, Git,
Python 3, tmux, nvim, fzf, ripgrep, fd, pgrep and the dotfiles commands.
PDFs need Poppler and qpdf (`brew install poppler qpdf` or Arch
`pacman -S poppler qpdf`); Tesseract and language data are optional.
Prepare test dependencies once per checkout and after lockfile changes:

```sh
cd ~/dotfiles/pi
for pkg in delegate immortalize pdf-reader; do
  (cd "picosystem/$pkg" && npm ci --ignore-scripts) || break
done
```

Run [`pi-check`](../../../scripts/pi-check/pi-check.mjs) from anywhere. It checks
links, binaries, installed schemas, the local model catalog, discovery,
types against the installed host and package tests. It runs real Pi offline
with a mock model, temporary sessions, a local MCP fixture, stub notifications
and a fake terminal and clipboard. The native-agent check runs the installed SDK
against a fake CLI with a disposable home and PATH. The [thread tests](../../picosystem/threads/README.md#verify)
also run interactive Pi on isolated tmux servers. The RPC probe can briefly
take real idle locks. No automatic installs; failures exit nonzero, optional
omissions warn. For native UI checks, try `ctrl+b`, `/notifi test`, `/woke` and `/immortalize` in `qpi`
in a fresh tmux pane.

`pi-check --live` additionally spends one small Codex prompt and runs a
public search and fetch with the web profile's tools, real [Exa](#exa-sign-in)
and a mock model. This checks connectivity, not behavior.
