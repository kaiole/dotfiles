# Dotfiles

Personal Linux (Hyprland) and macOS config. Start with the
[feature map](docs/features/README.md); follow the relevant component guide
before editing. Keep the route and affected behavior docs current. Maps
describe current wiring unless they state an intent or constraint; flag
conflicts rather than silently changing requirements.

- **Edits are live.** [Installer](scripts/install) links this tree into home.
  Update its platform/link table when moving or wiring components. Pull,
  rebase and branch-switch hooks can apply changes automatically.
- **Colors:** read [theme rules](theme/AGENTS.md) first. Never edit generated
  outputs (the theme block in [.gitignore](.gitignore)); edit the matching
  `theme/templates/<path>` and render with `theme`.
- **Separate Git repos:** `skills`, `pi/picosystem/{pdf-reader,split-editor}`.
  Commit and push inside first, then bump the parent pointer.
- **Experiments and Claude global instructions:** read
  [eval rules](evals/AGENTS.md) first. Live runs require explicit approval.

## Verify

`./check` runs [offline checks](docs/checks.md) from this checkout;
`./check docs` checks links and navigation only. On an installed host,
`scripts/install --check` reports drift without applying it. See the feature
for integration and live checks.

## Commits

Group coherent changes with tests and docs; keep unrelated behavior separate.
Conventional Commits: `type(component-dir): imperative summary` under 50
characters. Only add a body for context not evident in the diff (cause,
rationale, measurements, rejected alternatives); blank line, wrap at 72,
`- ` bullets for distinct changes.
