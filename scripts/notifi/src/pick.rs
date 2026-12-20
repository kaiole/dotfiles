//! Native tmux tree. Take a snapshot on open; don't hold the records lock
//! while browsing. Only Enter (or a row shortcut) runs the visit command.

use crate::agents::{self, Agent};
use crate::dbus::Daemon;
use crate::die;
use crate::tmux::{self, Pane};

/// Before its first prompt an interactive harness has no notification record.
/// Prefer the hook's name once known, even if a tool owns the terminal now.
fn rows<'a>(
    panes: impl Iterator<Item = &'a Pane>,
    agents: &'a [Agent],
    filter: &str,
) -> Vec<(&'a Pane, &'a str)> {
    let mut rows = Vec::new();
    for pane in panes {
        let agent = agents.iter().find(|a| a.pane.id == pane.id);
        let (name, status) = if let Some(agent) = agent {
            let status = if agent.running {
                "running"
            } else if agent.seen.is_some() {
                "seen"
            } else {
                "pending"
            };
            (agent.app.as_str(), status)
        } else if matches!(pane.command.as_str(), "pi" | "claude") {
            (pane.command.as_str(), "")
        } else {
            continue;
        };
        if filter == "all" || filter == status {
            rows.push((pane, name));
        }
    }
    rows
}

/// The views, this one bracketed, in the colors of @agent-active and
/// @agent-inactive. The labels keep their place as the brackets move.
/// They head the tree in its pane's top border, drawn in spaces, which
/// no sort order or cursor moves; the pane-mode-changed hook in tmux/agents.conf removes
/// the border once the pane leaves the tree.
fn views(filter: &str) -> String {
    [("all", "All"), ("running", "Running"), ("pending", "Pending"), ("seen", "Seen")]
        .iter()
        .map(|&(view, label)| {
            if view == filter {
                format!("#{{@agent-active}}[{label}]")
            } else {
                format!("#{{@agent-inactive}} {label} ")
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Window rows summarize matching panes with icons, even if a shell is
/// active. Let tmux expand names and titles as data, never command text.
fn tree(origin: &str, rows: &[(&Pane, &str)], filter: &str) -> String {
    let mut harness = String::new();
    let mut ids = Vec::new();
    for (pane, app) in rows {
        ids.push(&pane.id[1..]);
        let app = match *app {
            "pi" | "claude" => app,
            _ => "agent",
        };
        harness.push_str(&format!("#{{?#{{==:#{{pane_id}},{}}},{app},}}", pane.id));
    }
    let matches = format!("#{{m/r:^%({})$,#{{pane_id}}}}", ids.join("|"));
    // Pass the snapshot to Enter, not the status filter: a running agent
    // that finished while we were reading its preview is still the target.
    let listed = ids.join(",");
    let views = views(filter);
    // Like choose-tree, omit empty titles and the default hostname.
    let title =
        r##"#{?#{&&:#{pane_title},#{!=:#{pane_title},#{host_short}}},: "#{qh:pane_title}",}"##;
    let pane = format!("#{{E:@agent-icon}}{harness}{title}");
    let window = format!("#{{qh:window_name}}  #{{P:#{{?{matches},#{{E:@agent-icon}},}}}}");
    let format = format!(
        "#{{?pane_format,{pane},window_format,{window},#{{?session_attached,(attached),}}}}"
    );
    // %% is a tmux argument, not shell code. run-shell quotes it for the
    // shell only after tmux has parsed the command (including apostrophes).
    format!(
        r#"set -p -t '{origin}' @notifi-tree 1
set -p -t '{origin}' pane-border-format '{views}#[default]'
set -w -t '{origin}' pane-border-lines spaces
set -w -t '{origin}' pane-border-status top
choose-tree -Zw -t '{origin}' -f '{matches}' -F '{format}' "run-shell '\"\$HOME/.local/bin/notifi\" visit {listed} #{{q:1}} #{{q:client_tty}}' '%%'"
"#
    )
}

// choose-tree supplies =session:, =session:window. or =session:window.%pane.
// For a parent row, go to its first matching agent, never a sibling shell.
fn selected<'a>(rows: &[(&'a Pane, &str)], target: &str) -> Option<&'a Pane> {
    let target = target.strip_prefix('=')?;
    let (title, id) = target.split_once('.').unwrap_or((target, ""));
    rows.iter()
        .map(|&(pane, _)| pane)
        .filter(|pane| {
            if !id.is_empty() {
                pane.id == id
            } else if title.ends_with(':') {
                pane.title.starts_with(title)
            } else {
                pane.title == title
            }
        })
        .min_by_key(|pane| {
            let index = |s: &str| s.parse::<u32>().unwrap_or_default();
            (
                index(pane.title.rsplit(':').next().unwrap_or_default()),
                index(&pane.id[1..]),
            )
        })
}

pub fn run(command: &str, args: &[String]) {
    let filter = match (command, args) {
        ("visit", [_, _, _]) | ("pick", []) => "all",
        ("pick", [filter]) if matches!(filter.as_str(), "running" | "pending" | "seen") => filter,
        _ => die("notifi pick [running | pending | seen]"),
    };
    let Some((socket, session)) = tmux::here() else {
        die("notifi pick requires tmux")
    };
    let mut daemon = Daemon::default();
    let mut found = agents::ask_on(&socket, true).finish(&mut daemon);
    let Some(server) = found.servers.get_mut(&socket) else {
        return;
    };
    let mut rows = rows(server.panes.values(), &found.agents, filter);
    if let [listed, target, tty] = args {
        rows.retain(|(pane, _)| listed.split(',').any(|id| id == &pane.id[1..]));
        if let Some(pane) = selected(&rows, target).cloned() {
            found.visit(&pane, &session, Some(tty), &mut daemon);
        }
        return;
    }
    let Some(client) = tmux::latest(&server.clients, &session) else {
        return;
    };
    let mut asked = std::mem::take(&mut server.asked);
    // choose-tree ignores a filter with no matches, showing the whole server.
    if rows.is_empty() {
        let message = if filter == "all" {
            "No agents".into()
        } else {
            format!("No {filter} agents")
        };
        tmux::say(&mut asked, client, &message);
    } else {
        // choose-tree ignores a second invocation in tree mode. Only
        // leave the previous tree once we know there are matches.
        let origin = &client.pane_id;
        let replace = format!(
            "if-shell -F -t '{origin}' '#{{==:#{{pane_mode}},tree-mode}}' {{ send-keys -t '{origin}' q }}\n"
        );
        asked.tell(&(replace + &tree(origin, &rows, filter)));
    }
    asked.finish();
}
