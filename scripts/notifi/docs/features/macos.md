# Return to an agent on macOS

Click the **Notifi** banner or its Notification Center entry to bring
Ghostty forward and select the agent's tmux session, window and pane.
Closing a banner leaves a pending agent pending. A click, a [tmux visit](tmux.md),
a new turn or exit clears it; ordinary tmux navigation doesn't.

## First use and permissions

Install Xcode Command Line Tools and Ghostty 1.4+ with `macos-applescript`
enabled (default). [The installer](../../../install) runs [macos/build](../../macos/build)
to compile, ad-hoc sign and register `~/Applications/Notifi.app` with Launch
Services. No launch agent or Dock icon. The build reuses a valid unchanged
bundle: a new signature may require a fresh Automation grant.

1. Run `/notifi test` in Pi inside tmux. Allow notifications for **Notifi**.
2. Switch away, click the notification and allow Notifi to control
   **Ghostty**. Check that the original pane is selected and now seen.
3. Retry if a permission prompt timed out. Check System Settings →
   Notifications and Focus for banners or sound, and Privacy & Security →
   Automation for Ghostty access.

`sent` means Notification Center accepted the request, not that you saw it.
If `notifi status` says `blocked`, check the [SSH rule](lifecycle.md#desktop-delivery-over-ssh).
Normal completion and input requests stay quiet when a focused client shows
that tmux window. Failures still notify. Manual interruptions are silent
and seen, even with `--force`. See [events](lifecycle.md#events).

## How a click finds the right pane

1. [`show`](../../src/show.rs) writes a unique `banner` ID to the pane's
   record and releases the lock **before** asking Notification Center. The
   [Swift helper](../../macos/Notifi.swift) times out submission after 8 s,
   before Pi's 10 s timeout, so an unanswered permission prompt can't leave
   a stale request. Failure leaves the stop available in tmux.
2. There's no waiter. Notification Center can relaunch the helper on click;
   it calls `~/.local/bin/notifi focus-banner <id>`. [Rust](../../src/macos.rs)
   checks the ID, agent, server PID and live pane. It orders clients on that
   server by same session first, then most recently active.
3. [AppleScript](../../macos/focus.applescript) matches those client TTYs
   to Ghostty terminals. With no match it opens a new Ghostty window and
   attaches to that session. Rust waits up to two seconds for that specific
   new TTY to attach, never picking another client instead.
4. Automation permission can take time. Without holding the lock through
   the prompt, Rust rechecks the record and live target before switching
   tmux and marking the agent seen. Removal is best effort by unique ID;
   a late click or removal can't target a newer banner for the same pane.

## Verify

[Run the suite](../../README.md#tests) on macOS. In [test_notifi.py](../../test_notifi.py),
`-k click` covers moved, stale and detached targets. `-k prompt_during`
checks for a new turn during submission or Automation. The helper and
`osascript` are stubbed; use the [first-use check](#first-use-and-permissions)
for actual delivery, permissions and Ghostty focus.
