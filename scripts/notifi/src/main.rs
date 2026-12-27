//! Desktop notifications for coding agents in tmux, on macOS and Hyprland.
//!
//! `show` notifies for the agent in this tmux pane. On Hyprland a
//! detached waiter stays until the notification closes and runs its Focus
//! action. An agent whose notification is closed without that stays pending,
//! and one that was gone to, or that stopped in view, stays seen: `pending`
//! lists both, `seen` the seen ones, and `next` focuses the pending ones,
//! then goes round the seen ones. Only a dismiss forgets an agent that
//! stopped. `go` is `next` unless a notification is on screen, whose action
//! it runs. `dismiss` forgets the agent from any later process. `start`
//! says that the agent is at work again, and `running` lists those.
//!
//! On macOS (Notifi.app calls back on click) or without a desktop, the
//! same record is available in tmux: `pick` opens a native tree, `next --tmux`
//! goes to them, and each pane says its agent's state in an option. See
//! README.md.
//!
//! Key binds run this, so what it starts and what it waits for is kept
//! short: read "Speed" in README.md before adding to either.

mod agents;
mod dbus;
mod desktop;
mod hyprland;
#[cfg(target_os = "macos")]
mod macos;
mod pick;
mod run;
mod show;
mod state;
mod tmux;

use std::env;
use std::fmt::Display;
use std::io::{self, Write};
use std::process;

use agents::Event;
use dbus::Daemon;

const USAGE: &str = "    notifi show [--event EVENT] [--app NAME] [--force] [-v]
    notifi start [--app NAME] [--hook]
    notifi dismiss [--app NAME]
    notifi register-pi
    notifi pending
    notifi seen
    notifi running
    notifi next [--tmux | --running | --pending | --seen]
    notifi go
    notifi pick [running | pending | seen]
    notifi status";

/// Each command's options; those that take an argument end in "=".
const OPTIONS: [(&str, &[&str]); 10] = [
    (
        "show",
        &["-v", "--verbose", "--force", "--event=", "--app="],
    ),
    ("start", &["--app=", "--hook"]),
    ("dismiss", &["--app="]),
    ("register-pi", &[]),
    ("pending", &[]),
    ("seen", &[]),
    ("running", &[]),
    ("next", &["--tmux", "--running", "--pending", "--seen"]),
    ("go", &[]),
    ("status", &[]),
];

/// Ends with status 1, never 2, which Claude Code reads from a hook as
/// "block this".
pub fn die(message: impl Display) -> ! {
    let _ = writeln!(io::stderr(), "{message}");
    process::exit(1)
}

fn print(line: impl Display) {
    let _ = writeln!(io::stdout(), "{line}");
}

struct Options {
    app: String,
    event: &'static Event,
    flags: Vec<String>,
}

impl Options {
    fn has(&self, flag: &str) -> bool {
        self.flags.iter().any(|given| given == flag)
    }
}

fn options(allowed: &[&str], words: &[String]) -> Result<Options, String> {
    let (mut app, mut event) = ("agent".to_string(), "finished".to_string());
    let mut flags = Vec::new();
    let mut words = words.iter();
    while let Some(word) = words.next() {
        if !word.starts_with('-') {
            return Err(format!("unexpected argument '{word}'"));
        }
        let (name, value) = match word.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (word.as_str(), None),
        };
        if allowed.contains(&name) {
            if value.is_some() {
                return Err(format!("option {name} must not have an argument"));
            }
            flags.push(name.to_string());
        } else if allowed.contains(&format!("{name}=").as_str()) {
            let Some(value) = value.or(words.next().map(String::as_str)) else {
                return Err(format!("option {name} requires argument"));
            };
            *(if name == "--app" {
                &mut app
            } else {
                &mut event
            }) = value.into();
        } else {
            return Err(format!("option {name} not recognized"));
        }
    }
    let Some(event) = agents::find_event(&event) else {
        let events: Vec<&str> = agents::EVENTS.iter().map(|event| event.name).collect();
        return Err(format!("--event is one of {}", events.join(", ")));
    };
    Ok(Options { app, event, flags })
}

fn main() {
    let words: Vec<String> = env::args_os()
        .skip(1)
        .map(|word| word.to_string_lossy().into_owned())
        .collect();
    let command = words.first().map_or("", String::as_str);
    if command == "-h" || command == "--help" {
        return print(format!("usage:\n{USAGE}"));
    }
    #[cfg(target_os = "macos")]
    if let [cmd, id] = words.as_slice()
        && cmd == "focus-banner"
    {
        return macos::focus(id);
    }
    if command == "pick" || command == "visit" {
        return pick::run(command, &words[1..]);
    }
    let Some((_, allowed)) = OPTIONS.iter().find(|(name, _)| *name == command) else {
        die(format!("usage:\n{USAGE}"));
    };
    let options = match options(allowed, &words[1..]) {
        Ok(options) => options,
        Err(error) => die(format!("notifi {command}: {error}\n{USAGE}")),
    };

    match command {
        "status" => {
            let allowed = show::Desktop::ask().allowed();
            print(if allowed { "allowed" } else { "blocked" });
        }
        "dismiss" => agents::dismiss(&options.app),
        "register-pi" => tmux::register_pi(),
        "start" => show::start(&options.app, options.has("--hook")),
        "pending" | "seen" | "running" => list(command),
        "next" if options.has("--tmux") => agents::next_here(),
        "next" if options.has("--running") => {
            agents::next_running(agents::ask(true), &mut Daemon::default())
                .iter()
                .for_each(print);
        }
        "next" => {
            let which = if options.has("--pending") {
                agents::Which::Pending
            } else if options.has("--seen") {
                agents::Which::Seen
            } else {
                agents::Which::Any
            };
            agents::next(agents::ask(true), &mut Daemon::default(), which)
                .iter()
                .for_each(print);
        }
        "go" => agents::go().iter().for_each(print),
        _ => {
            let outcome = show::show(&options.app, options.event, options.has("--force"));
            if options.has("-v") || options.has("--verbose") {
                print(&outcome);
            }
            if outcome.starts_with("failed") {
                let sender = if cfg!(target_os = "macos") {
                    "Notifi.app"
                } else {
                    "notify-send"
                };
                die(format!("notifi: {sender} {outcome}"));
            }
        }
    }
}

/// How long it has been since then, as it is listed: "<1m", "12m", "1h05m".
fn long(since: f64, now: f64) -> String {
    let minutes = ((now - since) / 60.0) as u64;
    match minutes {
        0 => "<1m".into(),
        1..60 => format!("{minutes}m"),
        _ => format!("{}h{:02}m", minutes / 60, minutes % 60),
    }
}

fn list(command: &str) {
    let Some(asked) = agents::ask(false) else {
        return;
    };
    let found = asked.finish(&mut Daemon::default());
    if command == "running" {
        let now = state::now();
        for agent in found.running() {
            print(format!("{}\t{}", agent.pane.title, long(agent.since, now)));
        }
        return;
    }
    for agent in found.waiting() {
        let line = format!("{}\t{}", agent.pane.title, agent.event.body);
        if command == "pending" {
            let state = if agent.seen.is_some() {
                "seen"
            } else {
                "pending"
            };
            print(format!("{line}\t{state}"));
        } else if agent.seen.is_some() {
            print(line);
        }
    }
}
