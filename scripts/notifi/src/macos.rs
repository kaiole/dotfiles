//! Notification Center owns the banners. The app calls back with a unique
//! request ID, never a pane name, command or saved client to blindly reuse.

use std::cmp::Reverse;
use std::env;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::state::{self, State};
use crate::{die, run, tmux};

fn helper() -> Command {
    let home = env::home_dir().unwrap_or_else(|| die("notifi: no home directory"));
    Command::new(home.join("Applications/Notifi.app/Contents/MacOS/Notifi"))
}

/// Removal is best effort. Neither an agent hook nor a tmux key should
/// wait under the record lock for AppKit. IDs are never reused.
pub fn remove(id: &str) {
    let mut command = helper();
    command
        .args(["remove", id])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    run::detach(&mut command);
    let _ = command.spawn();
}

fn banner(state: &State) -> Option<&str> {
    state.get("banner")?.as_str()
}

pub fn show(path: &Path, record: &State, title: &str, body: &str) -> String {
    let id = banner(record).unwrap_or_default(); // empty outside tmux
    let result = helper().args(["show", id, title, body]).output();
    let sent = result.as_ref().is_ok_and(|out| out.status.success());
    if !id.is_empty() {
        // A prompt, visit or replacement could have arrived while macOS
        // was asking permission. Its removal may have preceded delivery.
        let _lock = state::lock();
        match state::read(path) {
            Some(mut current) if banner(&current) == Some(id) => {
                if !sent {
                    current.remove("banner");
                    state::write(path, &current);
                }
            }
            _ => remove(id),
        }
    }
    match result {
        Ok(_) if sent => "sent".into(),
        Ok(out) => format!("failed: {}", String::from_utf8_lossy(&out.stderr).trim()),
        Err(error) => format!("failed: {error}"),
    }
}

/// Read the pane and clients afresh. The same socket and pane ID can
/// belong to a different server by the time a banner is clicked.
fn target(path: &Path, id: &str, stay: bool) -> Option<(State, tmux::Pane, tmux::Server)> {
    let record = state::read(path)?;
    if banner(&record)? != id || state::exited(&record) {
        return None;
    }
    let socket = record.get("socket")?.as_str()?;
    let mut server = tmux::read(socket, tmux::survey(socket, stay, false));
    let pane = server.panes.remove(record.get("pane")?.as_str()?)?;
    if pane.server != record.get("server")?.as_str()? {
        return None;
    }
    Some((record, pane, server))
}

pub fn focus(id: &str) {
    let path = {
        let _lock = state::lock();
        state::paths()
            .into_iter()
            .find(|path| state::read(path).is_some_and(|record| banner(&record) == Some(id)))
    };
    let Some(path) = path else { return };
    let Some((_, pane, mut server)) = target(&path, id, false) else {
        return;
    };
    server.clients.sort_by_key(|client| {
        (
            client.session_id != pane.session_id,
            Reverse(client.activity),
        )
    });

    // AppleScript can wait for Automation permission. Never hold the
    // record lock during that prompt, or assume the agent is still waiting.
    let output = Command::new("osascript")
        .args(["-e", include_str!("../macos/focus.applescript"), "--"])
        .arg(tmux::program())
        .args([&pane.socket, &pane.session_id])
        .args(server.clients.iter().map(|client| &client.tty))
        .output()
        .unwrap_or_else(|error| die(format!("notifi: osascript: {error}")));
    if !output.status.success() {
        die(String::from_utf8_lossy(&output.stderr));
    }
    let reply = String::from_utf8_lossy(&output.stdout);
    let new = reply.trim().strip_prefix("new:");
    let tty = new.unwrap_or(reply.trim());

    // A new terminal can report its TTY before tmux attaches. Wait only
    // for that client, never a different client that happens to be there.
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let lock = state::lock();
        let Some((mut record, pane, mut server)) = target(&path, id, true) else {
            return;
        };
        if let Some(client) = server.clients.iter().find(|c| c.tty == tty) {
            tmux::show(&mut server.asked, &pane, Some(client), true);
            if server.asked.finish().is_none() {
                die("notifi: could not select the tmux pane");
            }
            record.remove("banner");
            record.insert("seen".into(), state::now().into());
            state::write(&path, &record);
            remove(id);
            return;
        }
        server.asked.finish();
        drop(lock);
        if new.is_none() || Instant::now() >= deadline {
            die("notifi: Ghostty terminal is not attached to tmux");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}
