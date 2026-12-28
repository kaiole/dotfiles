# Pi configuration and extensions

Start with the [Pi feature map](docs/features/README.md).

- [Install links](../scripts/install) into `~/.pi/agent/` are live. Keep
  auth, sessions and model catalogs local. [Global instructions](config/global.md)
  become `~/.pi/agent/AGENTS.md` and apply to every Pi project, unlike this file.
- Start a fresh Pi for new defaults. `/reload` refreshes extensions and
  resources but **cancels running and queued workers**. Check `/subagents` first.
- For colors follow the [theme guide](../theme/AGENTS.md); never edit generated themes.

## Verify

Run [pi-check](../scripts/pi-check/pi-check.mjs) offline after upgrades or
extension changes. See [prerequisites, setup and UI probes](docs/features/setup.md#verify)
first. It needs an installed host and can briefly take idle locks. The
root `./check` runs a smaller isolated subset. `pi-check --live` also
spends provider quota and calls Exa.
