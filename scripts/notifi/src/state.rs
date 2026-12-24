//! Records. Each agent has at most one: a file that says that it is at
//! work (running) or what it is waiting with and, while its notification is
//! up, how to close it. Without the notification a waiting agent is
//! pending, or seen once the user went to it or if it stopped in view. The
//! agent's tmux pane says the same in an option, for tmux's tree.

use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use crate::run::{self, Running};
use crate::{die, tmux};

pub type State = Map<String, Value>;

/// Pi calls notifi directly with execFile, so its process is our parent.
/// Capture it before waiting for tmux or the lock. Claude's hook shell is
/// short-lived and must not be mistaken for the agent.
pub fn new(app: &str) -> State {
    let mut state = State::new();
    state.insert("app".into(), app.into());
    if app == "pi" {
        let pid = unsafe { libc::getppid() };
        state.insert(
            "agent".into(),
            json!({"pid": pid, "started": run::start_time(pid)}),
        );
    }
    state
}

/// An exit can skip dismiss and leave a shell in the same pane. Older
/// records have no process identity; keep those until the usual cleanup.
pub fn exited(state: &State) -> bool {
    let Some(agent) = state.get("agent") else {
        return false;
    };
    let Some(pid) = agent["pid"].as_i64().and_then(|n| i32::try_from(n).ok()) else {
        return false;
    };
    if pid <= 1 {
        return true; // Already orphaned when notifi started.
    }
    if let Some(started) = run::start_time(pid) {
        return agent["started"].as_str().is_some_and(|old| old != started);
    }
    // A failed lookup alone isn't proof of exit. Signal 0 only probes.
    (unsafe { libc::kill(pid, 0) } == -1)
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

pub fn directory() -> PathBuf {
    let runtime = env::var_os("XDG_RUNTIME_DIR")
        .filter(|runtime| !runtime.is_empty())
        .map_or_else(
            || format!("/tmp/notifi-{}", unsafe { libc::getuid() }).into(),
            PathBuf::from,
        );
    runtime.join("notifi")
}

/// Serializes reads and changes of the records, until it is dropped.
pub struct Lock(#[allow(dead_code)] File);

pub fn lock() -> Lock {
    let directory = directory();
    let locked = DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&directory)
        .and_then(|()| {
            let mut lock = OpenOptions::new();
            lock.read(true).write(true).create(true).truncate(false);
            lock.mode(0o600).open(directory.join("lock"))
        })
        .and_then(|lock| lock.lock().map(|()| lock));
    match locked {
        Ok(lock) => Lock(lock),
        Err(error) => die(format!("notifi: {}: {error}", directory.display())),
    }
}

/// One record per tmux pane, or per app outside tmux.
pub fn path(app: &str) -> PathBuf {
    let key = tmux::own().map_or(app.into(), |(socket, pane)| socket + &pane);
    let name = key.replace('%', "%25").replace('/', "%2F");
    directory().join(name + ".json")
}

pub fn paths() -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(directory()) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|kind| kind == "json"))
        .collect()
}

pub fn read(path: &Path) -> Option<State> {
    match serde_json::from_str(&fs::read_to_string(path).ok()?).ok()? {
        Value::Object(state) => Some(state),
        _ => None,
    }
}

pub fn write(path: &Path, state: &State) {
    let text = Value::Object(state.clone()).to_string();
    if let Err(error) = fs::write(path, text) {
        die(format!("notifi: {}: {error}", path.display()));
    }
}

/// What the record says its agent is, in a word.
pub fn label(state: &State) -> &'static str {
    if state.contains_key("running") {
        "running"
    } else if state.contains_key("seen") {
        "seen"
    } else {
        "pending"
    }
}

/// Has the pane of the record say what `write` wrote of it or, with
/// `forgotten`, that it has no agent any more. Outside tmux there is none.
///
/// The tmux that tells it is returned: a later one may overtake it, so
/// wait for it (`finish`) wherever another word for the pane may follow.
pub fn publish(state: &State, forgotten: bool) -> Running {
    let text = |key| state.get(key).and_then(Value::as_str);
    match (text("socket"), text("pane")) {
        (Some(socket), Some(pane)) => tmux::mark(socket, pane, (!forgotten).then(|| label(state))),
        _ => Running::default(),
    }
}

/// As `publish`, by a tmux of the record's server that stayed (`asked`),
/// and waited for.
pub fn publish_by(asked: Running, state: &State, forgotten: bool) {
    match state.get("pane").and_then(Value::as_str) {
        Some(pane) => tmux::mark_by(asked, pane, (!forgotten).then(|| label(state))),
        None => drop(asked.finish()),
    }
}

pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |now| now.as_secs_f64())
}

/// What the record says of its notification, while it has one.
pub fn toast(state: &State) -> Option<&State> {
    state.get("toast")?.as_object()
}

/// The live notify-send of the record's notification, if it has one.
///
/// notify-send exits with its notification, so without it the notification
/// is gone. It lingers if the daemon died (dunst exits with Hyprland).
pub fn sender(state: &State) -> Option<i32> {
    let toast = toast(state)?;
    let pid = i32::try_from(toast.get("pid")?.as_i64()?).ok()?;
    let started = toast.get("started")?.as_str()?;
    let same = pid > 0 && !started.is_empty() && run::start_time(pid).as_deref() == Some(started);
    same.then_some(pid)
}
