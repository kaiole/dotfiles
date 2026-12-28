# notifi

Use the [README](README.md) to find the relevant notification or tmux
workflow, [build instructions](README.md#requirements) and [integration tests](README.md#tests).

**Read [Speed](docs/features/speed.md) before adding a process or waiting for one.**
The desktop and tmux keys run this CLI directly. Never return status 2 from
a hook: Claude Code interprets it as a request to block the action.
