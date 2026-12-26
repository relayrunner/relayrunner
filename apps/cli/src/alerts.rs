//! `relayrunner alerts`: what's wrong in a workspace now, such as a provider that stopped starting
//! jobs (GET /api/workspaces/:id/alerts), with the CLI's agent sign-in like `order`. Commands that
//! already read a workspace say how many are open (`notice`), so a script or agent that runs one
//! notices without asking.

use crate::agent_auth::{self, Granted, Session};
use crate::api::{self, Reply};
use crate::error::Error;
use crate::history::{ago, now_ms};
use crate::ui;
use crate::whoami::iso_seconds;
use serde::Deserialize;
use serde_json::Value;

const USAGE: &str = "Usage: relayrunner alerts [--workspace ID] [--json]";

#[derive(Debug, Default, PartialEq)]
struct Args {
    json: bool,
    workspace: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Alert {
    title: String,
    detail: String,
    since: String,
    url: String,
}

fn parse(args: &[String]) -> Result<Args, Error> {
    let invalid = |message: String| Error::new("INVALID_ARGUMENT", message);
    let mut parsed = Args::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let id = match arg.as_str() {
            "--json" => {
                parsed.json = true;
                continue;
            }
            "--workspace" => rest.next().map(String::as_str).unwrap_or_default(),
            other => match other.strip_prefix("--workspace=") {
                Some(id) => id,
                None => return Err(invalid(format!("Unknown option {other:?}. {USAGE}"))),
            },
        };
        if id.is_empty() || id.starts_with('-') {
            return Err(invalid(format!(
                "--workspace takes a workspace id. {USAGE}"
            )));
        }
        parsed.workspace = Some(id.to_string());
    }
    Ok(parsed)
}

fn failed(reason: impl std::fmt::Display) -> Error {
    Error::new("ALERTS_FAILED", format!("Couldn't read alerts: {reason}."))
}

fn read(session: &mut Session, workspace: &Granted) -> Result<Value, Error> {
    let server = session.server.clone();
    let path = format!("/api/workspaces/{}/alerts", api::encode(&workspace.id));
    match agent_auth::call(session, "GET", &path, Some(&workspace.id), None)? {
        Reply::Ok(body) => Ok(body),
        Reply::Revoked => Err(failed("the CLI's sign-in was revoked")),
        Reply::Status(404 | 405, _) => Err(failed(format!("{server} doesn't share alerts yet"))),
        Reply::Status(status, body) => Err(failed(api::failure_reason(&server, status, &body))),
        Reply::Unreachable(reason) => Err(failed(reason)),
    }
}

fn alerts(body: &Value) -> Result<Vec<Alert>, Error> {
    serde_json::from_value(body["alerts"].clone())
        .map_err(|_| failed("the gateway sent an unexpected response"))
}

pub fn command(args: &[String]) -> Result<(), Error> {
    let args = parse(args)?;
    if args.json {
        // Sign-in and other prose go to stderr, so stdout carries only the JSON.
        ui::use_stderr();
    }
    let (mut session, workspace) = agent_auth::workspace_session(args.workspace.as_deref())?;
    let body = read(&mut session, &workspace)?;
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&body).expect("serializes")
        );
        return Ok(());
    }
    println!("{}", text(&alerts(&body)?, &workspace.name, now_ms()));
    Ok(())
}

fn text(alerts: &[Alert], workspace: &str, now: u64) -> String {
    if alerts.is_empty() {
        return format!("No open alerts in {workspace}.");
    }
    alerts
        .iter()
        .map(|alert| {
            let started = iso_seconds(&alert.since)
                .and_then(|at| u64::try_from(at).ok())
                .map(|at| format!(" (started {})", ago(now.saturating_sub(at * 1000))))
                .unwrap_or_default();
            format!(
                "! {}{started}\n  {}\n  {}",
                alert.title, alert.detail, alert.url
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Says on stderr that the workspace has open alerts, so it never mixes with a command's JSON. A
/// gateway that can't be asked says nothing: the command that called this has done its own work.
pub fn notice(session: &mut Session, workspace: &Granted) {
    let open = read(session, workspace).and_then(|body| alerts(&body));
    if let Some(line) = open.ok().and_then(|open| notice_text(&open, workspace)) {
        eprintln!("{line}");
    }
}

fn notice_text(open: &[Alert], workspace: &Granted) -> Option<String> {
    let first = &open.first()?.title;
    let more = match open.len() - 1 {
        0 => String::new(),
        more => format!(" (and {more} more)"),
    };
    Some(format!(
        "! Open alert in {}: {first}{more}. Run `relayrunner alerts --workspace {}` for how to fix it.",
        workspace.name, workspace.id
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(list: &[&str]) -> Result<Args, Error> {
        parse(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    fn open(titles: &[&str]) -> Vec<Alert> {
        let list: Vec<_> = titles
            .iter()
            .map(|title| {
                json!({
                    "kind": "provider-stalled",
                    "title": title,
                    "detail": "Check its status page.",
                    "since": "2026-12-25T10:00:00.000Z",
                    "url": "https://app.example/router",
                })
            })
            .collect();
        alerts(&json!({ "alerts": list })).unwrap()
    }

    #[test]
    fn reads_its_options() {
        assert_eq!(args(&[]).unwrap(), Args::default());
        let named = Args {
            json: true,
            workspace: Some("ws_1".into()),
        };
        assert_eq!(args(&["--workspace", "ws_1", "--json"]).unwrap(), named);
        assert_eq!(args(&["--json", "--workspace=ws_1"]).unwrap(), named);
        assert!(args(&["--workspace"]).is_err());
        assert!(args(&["--workspace", "--json"]).is_err());
        assert!(args(&["--workspace="]).is_err());
        assert!(args(&["list"]).is_err());
    }

    #[test]
    fn says_what_is_wrong_and_since_when() {
        // Two hours after it started.
        let now = 1_766_664_000_000 + 365 * 86_400_000;
        let two = text(
            &open(&["Depot isn't starting your jobs", "mac is offline"]),
            "Acme",
            now,
        );
        assert_eq!(
            two,
            "! Depot isn't starting your jobs (started 2h ago)\n  Check its status page.\n  https://app.example/router\n\n! mac is offline (started 2h ago)\n  Check its status page.\n  https://app.example/router"
        );
        assert_eq!(text(&[], "Acme", now), "No open alerts in Acme.");
        assert!(alerts(&json!({ "error": "nope" })).is_err());
    }

    #[test]
    fn notices_only_when_something_is_open() {
        let workspace = Granted {
            id: "ws_1".into(),
            name: "Acme".into(),
            can_write: false,
        };
        assert_eq!(notice_text(&[], &workspace), None);
        assert_eq!(
            notice_text(&open(&["A", "B", "C"]), &workspace).unwrap(),
            "! Open alert in Acme: A (and 2 more). Run `relayrunner alerts --workspace ws_1` for how to fix it."
        );
    }
}
