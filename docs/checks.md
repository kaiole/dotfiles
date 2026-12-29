# What to run

[./check](../check) runs from the checkout, **not** the symlinks in home.
It needs Bash, Git and Python 3.9+. It checks docs first, then exercises
private sync with local disposable Git repos, the skel template when present,
session discovery and, with their tools available:

- fzf picker, Zsh syntax and completion, awake fixtures (jq), Linux ROS
  dispatch and startup with stubs (flock, timeout; no Distrobox).
- Neovim 0.12+ tests without user init or plugins, plus a disposable theme
  build and second-pass drift check. No palette switch or reload.
- Node 22.19+ Pi package tests with no installed SDK, including split-editor
  when present. [Thread tests](../pi/picosystem/threads/README.md#verify)
  use private tmux servers if tmux is available. No provider, real inhibitors
  or dependency setup.

Missing optional tools or submodules are reported as skips, not installed.
For a documentation-only change use `./check docs`. The [link checker](check_links.py)
checks local inline Markdown links, heading fragments, repo-relative source
pointers into `docs/`, and navigation from the [map](features/README.md).
Use README indexes for feature pages, including component maps. Existing
READMEs can serve as indexes directly. Git supplies tracked and non-ignored
new files. Submodules contribute entry docs, not template projects; eval
fixtures and candidate prompts aren't repository documentation. Cross-links
don't replace a feature's entry in its own component index.
This tests reachability, not whether a label describes the right behavior.

## Separate checks

- **Installed host:** `scripts/install --check` includes `theme check` and
  submodule pins. For actual application validation see [Hyprland](../hypr/AGENTS.md#verify),
  [Ghostty and tmux](../tmux/README.md), [Neovim](../nvim/AGENTS.md#verify),
  [Zsh](../zsh/README.md#checks) and [ROS](../scripts/tmux-sessionizer/ROS.md#validation).
  Startup, reload and real container checks can affect the running environment.
- **Pi:** [pi-check](../pi/docs/features/setup.md#verify) needs installed resources and can
  take idle locks even offline. [PDF tests](../pi/picosystem/pdf-reader/README.md#verify)
  require prepared dependencies. `--live` on pi-check spends quota.
- **Native builds:** [notifi integration](../scripts/notifi/README.md#tests)
  rebuilds the linked release binary. For Rust unit tests with cached crates,
  run `cargo test --locked --offline` from the crate (notifi on either OS;
  [Waybar media and wallpaper picker](../scripts/README.md#dependencies) on Linux).
- **Experiments:** separate [eval rules](../evals/AGENTS.md), offline tests only
  unless explicitly approved.
