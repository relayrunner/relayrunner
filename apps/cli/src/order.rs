//! Read and replace the runner order through the dashboard's workspace routes.

use crate::agent_auth::{self, Granted, Session};
use crate::api::{self, Reply};
use crate::error::Error;
use crate::ui;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const USAGE: &str = "Usage: relayrunner order [--workspace ID] [--repo OWNER/NAME] [--json]\n       relayrunner order set <step>... [--workspace ID] [--repo OWNER/NAME] [--version V] [--yes]\n       relayrunner order reset --repo OWNER/NAME [--workspace ID] [--yes]\nSteps: provider[:cap][:once|:strict][:skip], such as github:80%, github:80%:strict, runloft:$5, celesto:$10:once or groundbox:80%:skip. Caps use N% or $N in whole numbers; :once makes a $N cap a one-time limit that never resets by itself; :strict makes an N% cap skip the step while its usage can't be read; the API checks provider support and ranges. Use machine for both kinds of self-hosted runner, or machine:personal and machine:shared, each optionally followed by :skip. Include each kind at most once. Quote steps containing $ in your shell.";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum MachineRunners {
    Personal,
    Shared,
}

impl MachineRunners {
    // MACHINE_RUNNER_LABELS in packages/runner-order/src/core.ts.
    fn label(self) -> &'static str {
        match self {
            Self::Personal => "Personal runners",
            Self::Shared => "Shared runners",
        }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
struct MinutesLimit {
    percent: u64,
    // A strict limit: the step also passes jobs on while its usage can't be read.
    #[serde(default, skip_serializing_if = "is_false")]
    strict: bool,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
struct SpendLimit {
    usd: u64,
    // A one-time limit: spend counts since its last reset, never starting over by itself.
    #[serde(default, skip_serializing_if = "is_false")]
    once: bool,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Step {
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runners: Option<MachineRunners>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit: Option<MinutesLimit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spend_limit: Option<SpendLimit>,
    #[serde(default, skip_serializing_if = "is_false")]
    skipped: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

fn usage(message: impl Into<String>) -> Error {
    Error::new("USAGE", message)
}

fn number(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn parse_step(value: &str) -> Result<Step, Error> {
    let mut parts = value.split(':');
    let key = parts.next().unwrap_or_default();
    if key.is_empty() || key.starts_with('-') || key.chars().any(char::is_whitespace) {
        return Err(usage(format!("Invalid provider key {key:?}.\n{USAGE}")));
    }
    let mut step = Step {
        key: key.into(),
        runners: None,
        limit: None,
        spend_limit: None,
        skipped: false,
    };
    for part in parts {
        if part == "skip" && !step.skipped {
            step.skipped = true;
        } else if part == "once" {
            match step.spend_limit.as_mut() {
                Some(limit) if !limit.once => limit.once = true,
                _ => return Err(usage("Put :once after a $N spend cap.")),
            }
        } else if part == "strict" {
            match step.limit.as_mut() {
                Some(limit) if !limit.strict => limit.strict = true,
                _ => return Err(usage("Put :strict after an N% minutes cap.")),
            }
        } else if key == "machine" {
            if step.runners.is_some() {
                return Err(usage(format!("Invalid step {value:?}.\n{USAGE}")));
            }
            step.runners = Some(match part {
                "personal" => MachineRunners::Personal,
                "shared" => MachineRunners::Shared,
                _ => return Err(usage(format!("Invalid step {value:?}.\n{USAGE}"))),
            });
        } else if let Some(percent) = part.strip_suffix('%') {
            if step.limit.is_some() || step.spend_limit.is_some() {
                return Err(usage("Use only one cap per step."));
            }
            step.limit = Some(MinutesLimit {
                percent: number(percent)
                    .ok_or_else(|| usage("Use a whole number followed by % for a minutes cap."))?,
                strict: false,
            });
        } else if let Some(usd) = part.strip_prefix('$') {
            if step.limit.is_some() || step.spend_limit.is_some() {
                return Err(usage("Use only one cap per step."));
            }
            step.spend_limit = Some(SpendLimit {
                usd: number(usd)
                    .ok_or_else(|| usage("Use $ followed by a whole number for a spend cap."))?,
                once: false,
            });
        } else {
            return Err(usage(format!("Invalid step {value:?}.\n{USAGE}")));
        }
    }
    Ok(step)
}

#[derive(Debug, Default, PartialEq)]
enum Action {
    #[default]
    Show,
    Set,
    Reset,
}

#[derive(Debug, Default, PartialEq)]
struct Args {
    action: Action,
    workspace: Option<String>,
    repo: Option<String>,
    version: Option<String>,
    yes: bool,
    json: bool,
    steps: Vec<Step>,
}

impl Args {
    fn parse(rest: &[String]) -> Result<Self, Error> {
        let mut args = Self::default();
        let mut rest = rest.iter().peekable();
        args.action = match rest.peek().map(|s| s.as_str()) {
            Some("set") => Action::Set,
            Some("reset") => Action::Reset,
            _ => Action::Show,
        };
        if args.action != Action::Show {
            rest.next();
        }
        while let Some(arg) = rest.next() {
            let (flag, inline) = match arg.split_once('=') {
                Some((flag, value)) if flag.starts_with("--") => (flag, Some(value.to_string())),
                _ => (arg.as_str(), None),
            };
            let mut value = || {
                inline
                    .clone()
                    .or_else(|| rest.next().cloned())
                    .filter(|v| !v.is_empty() && !v.starts_with('-'))
                    .ok_or_else(|| usage(USAGE))
            };
            match flag {
                "--workspace" => args.workspace = Some(value()?),
                "--repo" => args.repo = Some(value()?),
                "--version" if args.action == Action::Set => args.version = Some(value()?),
                "--yes" | "-y" if args.action != Action::Show && inline.is_none() => {
                    args.yes = true
                }
                "--json" if args.action == Action::Show && inline.is_none() => args.json = true,
                step if args.action == Action::Set && !step.starts_with('-') => {
                    args.steps.push(parse_step(step)?);
                }
                _ => return Err(usage(USAGE)),
            }
        }
        if let Some(repo) = &args.repo
            && !matches!(repo.split_once('/'), Some((owner, name)) if !owner.is_empty() && !name.is_empty() && !name.contains('/') && !repo.chars().any(char::is_whitespace))
        {
            return Err(usage("--repo takes OWNER/NAME, such as acme/web."));
        }
        if args.action == Action::Reset && args.repo.is_none() {
            return Err(usage(
                "Name the repository with --repo OWNER/NAME to reset its order.",
            ));
        }
        if args.action == Action::Set {
            if args.steps.is_empty() || args.steps.iter().all(|s| s.skipped) {
                return Err(usage("Keep at least one step turned on."));
            }
            let mut seen = Vec::new();
            for step in args.steps.iter().filter(|s| s.key == "machine") {
                for kind in [MachineRunners::Personal, MachineRunners::Shared] {
                    if step.runners.is_none() || step.runners == Some(kind) {
                        if seen.contains(&kind) {
                            return Err(usage(format!(
                                "{} are already in the order.",
                                kind.label()
                            )));
                        }
                        seen.push(kind);
                    }
                }
            }
        }
        Ok(args)
    }
}

#[derive(Deserialize)]
struct Order {
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Current {
    order: Order,
    scope: String,
    version: String,
    is_default: bool,
}

fn describe_steps(steps: &[Step]) -> String {
    steps
        .iter()
        .enumerate()
        .map(|(i, step)| {
            // The API sends keys only, so other providers show their key.
            let name = if step.key == "machine" {
                let label = step.runners.map_or("Self-hosted", MachineRunners::label);
                format!("{label} (machine)")
            } else {
                step.key.clone()
            };
            let cap = if let Some(limit) = &step.limit {
                let strict = if limit.strict {
                    ", skipped while usage is unknown"
                } else {
                    ""
                };
                format!("while under {}%{strict}", limit.percent)
            } else if let Some(limit) = &step.spend_limit {
                let per = if limit.once { " total" } else { "/mo" };
                format!("while under ${}{per}", limit.usd)
            } else if step.key == "machine" {
                "when available".into()
            } else {
                "no cap".into()
            };
            let state = if step.skipped { "skipped" } else { "on" };
            format!("  {}. {name}: {cap}; {state}", i + 1)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn describe(current: &Current, target: &str) -> String {
    format!(
        "{target} uses the {} order{}.\nVersion: {}\n{}",
        current.scope,
        if current.is_default { " (default)" } else { "" },
        current.version,
        describe_steps(&current.order.steps)
    )
}

fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn order_path(workspace: &str, repo: Option<&str>) -> String {
    let path = format!("/api/workspaces/{}/runner-order", encode(workspace));
    match repo {
        Some(repo) => format!("{path}?repo={}", encode(repo)),
        None => path,
    }
}

fn reply(server: &str, reply: Reply) -> Result<Value, Error> {
    let failed = |reason: String| {
        Error::new(
            "ORDER_FAILED",
            format!("Couldn't manage the runner order: {reason}."),
        )
    };
    match reply {
        Reply::Ok(body) => Ok(body),
        Reply::Status(409, body) if body["error"]["code"] == "RUNNER_ORDER_CHANGED" => {
            Err(Error::new(
                "RUNNER_ORDER_CHANGED",
                "Someone changed the runner order. Run the command again to review their changes before saving.",
            ))
        }
        Reply::Status(_, body) if body["error"]["code"] == "RUNNER_ORDER_INVALID" => {
            let mut message = body["error"]["message"]
                .as_str()
                .unwrap_or("The runner order isn't valid.")
                .to_string();
            if let Some(issues) = body["error"]["details"]["issues"].as_array() {
                for issue in issues {
                    let Some(detail) = issue["message"].as_str() else {
                        continue;
                    };
                    let path = issue["path"]
                        .as_array()
                        .map(|parts| {
                            parts
                                .iter()
                                .map(|part| match part {
                                    Value::String(s) => s.clone(),
                                    other => other.to_string(),
                                })
                                .collect::<Vec<_>>()
                                .join(".")
                        })
                        .unwrap_or_default();
                    message.push_str(&format!(
                        "\n  {}{detail}",
                        if path.is_empty() {
                            String::new()
                        } else {
                            format!("{path}: ")
                        }
                    ));
                }
            }
            Err(Error::new("RUNNER_ORDER_INVALID", message))
        }
        Reply::Revoked => Err(Error::new(
            "ORDER_AUTH_REQUIRED",
            "The gateway still rejected the CLI's sign-in after it signed in again. Check Settings › Agents, then run the command again.",
        )),
        Reply::Status(status, body) => Err(failed(api::failure_reason(server, status, &body))),
        Reply::Unreachable(reason) => Err(failed(reason)),
    }
}

fn read_current(body: &Value) -> Result<Current, Error> {
    serde_json::from_value(body.clone()).map_err(|_| {
        Error::new(
            "ORDER_FAILED",
            "The gateway sent an unexpected runner order response.",
        )
    })
}

fn set_body(args: &Args, current: &Current) -> Value {
    json!({
        "steps": args.steps,
        "version": args.version.as_deref().unwrap_or(&current.version)
    })
}

fn confirm(args: &Args, question: &str) -> Result<bool, Error> {
    if args.yes {
        return Ok(true);
    }
    if !ui::can_ask() {
        return Err(usage(
            "Run again with --yes to confirm the runner order change without a terminal.",
        ));
    }
    Ok(ui::confirm(question, false) == Some(true))
}

fn request(
    session: &mut Session,
    method: &str,
    path: &str,
    workspace: Option<&str>,
    body: Option<&Value>,
) -> Result<Value, Error> {
    let server = session.server.clone();
    reply(
        &server,
        agent_auth::call(session, method, path, workspace, body)?,
    )
}

fn changes_off(workspace: &Granted) -> Error {
    Error::new(
        "AGENT_CHANGES_OFF",
        format!(
            "The CLI can read {} but not change it. Turn on Allow changes for the RelayRunner CLI in Settings › Agents, then run the command again.",
            workspace.name
        ),
    )
}

pub fn command(rest: &[String]) -> Result<(), Error> {
    let args = Args::parse(rest)?;
    let (mut session, chosen) = agent_auth::workspace_session(args.workspace.as_deref())?;
    if args.action != Action::Show && !chosen.can_write {
        return Err(changes_off(&chosen));
    }
    let workspace = chosen.id.clone();
    let ws = Some(workspace.as_str());
    let path = order_path(&workspace, args.repo.as_deref());
    let target = args
        .repo
        .clone()
        .unwrap_or_else(|| format!("Workspace {}", chosen.name));
    let body = request(&mut session, "GET", &path, ws, None)?;
    if args.action == Action::Show && args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&body).expect("serializes")
        );
        return Ok(());
    }
    let current = read_current(&body)?;
    println!("{}", describe(&current, &target));
    if args.action == Action::Show {
        return Ok(());
    }

    let (method, body, question) = if args.action == Action::Set {
        let scope = if args.repo.is_some() {
            "repository"
        } else {
            "workspace"
        };
        println!(
            "\nThe new {scope} order will use:\n{}",
            describe_steps(&args.steps)
        );
        println!("Providers left out get no jobs.");
        if let Some(version) = &args.version {
            println!("Save only if the version is {version}.");
        }
        (
            "PUT",
            Some(set_body(&args, &current)),
            format!("Replace the runner order for {target}?"),
        )
    } else {
        let inherited = request(&mut session, "GET", &order_path(&workspace, None), ws, None)?;
        println!(
            "\nAfter the reset, {}",
            describe(&read_current(&inherited)?, &target)
        );
        (
            "DELETE",
            None,
            format!("Put {target} back on the workspace's runner order?"),
        )
    };
    if !confirm(&args, &question)? {
        println!("You kept the current runner order.");
        return Ok(());
    }
    let changed = read_current(&request(&mut session, method, &path, ws, body.as_ref())?)?;
    println!("\n{}", describe(&changed, &target));
    if args.action == Action::Set {
        for warning in dropped(&args.steps, &changed.order.steps) {
            eprintln!("{warning}");
        }
    }
    Ok(())
}

/// What the API left out of the order it saved. Older servers dropped a cap the provider didn't
/// take instead of refusing it, so compare what was sent with what came back.
fn dropped(sent: &[Step], saved: &[Step]) -> Vec<String> {
    let mut out = Vec::new();
    if sent.len() == saved.len() {
        for (i, (s, v)) in sent.iter().zip(saved).enumerate() {
            let (n, key) = (i + 1, &s.key);
            if s.limit.is_some() && v.limit.is_none() {
                out.push(format!("Warning: The API saved step {n} ({key}) without its minutes cap, because {key} doesn't take one."));
            }
            if s.spend_limit.is_some() && v.spend_limit.is_none() {
                out.push(format!("Warning: The API saved step {n} ({key}) without its spend cap, because {key} doesn't take one."));
            }
        }
    }
    if out.is_empty() && sent != saved {
        out.push("Warning: The saved order differs from the one you sent. Check it above.".into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Result<Args, Error> {
        Args::parse(&values.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    fn current(steps: Value, scope: &str, is_default: bool) -> Current {
        serde_json::from_value(json!({
            "order": { "steps": steps }, "scope": scope,
            "version": "version-1", "isDefault": is_default
        }))
        .unwrap()
    }

    #[test]
    fn warns_about_caps_the_api_dropped() {
        let sent = args(&["set", "depot:80%", "runloft:$5", "github"])
            .unwrap()
            .steps;
        let saved = current(
            json!([{ "key": "depot" }, { "key": "runloft", "spendLimit": { "usd": 5 } }, { "key": "github" }]),
            "workspace",
            false,
        );
        assert_eq!(
            dropped(&sent, &saved.order.steps),
            vec![
                "Warning: The API saved step 1 (depot) without its minutes cap, because depot doesn't take one."
            ]
        );
        let same = current(
            json!([{ "key": "depot", "limit": { "percent": 80 } }, { "key": "runloft", "spendLimit": { "usd": 5 } }, { "key": "github" }]),
            "workspace",
            false,
        );
        assert!(dropped(&sent, &same.order.steps).is_empty());
        assert_eq!(
            dropped(&sent, &saved.order.steps[..1]),
            vec!["Warning: The saved order differs from the one you sent. Check it above."]
        );
    }

    #[test]
    fn parses_steps_into_the_api_body() {
        let parsed = args(&[
            "set",
            "machine",
            "blacksmith:1%",
            "github:100%",
            "github",
            "runloft:$5",
            "groundbox:80%:skip",
            "github:skip:$100000",
        ])
        .unwrap();
        assert_eq!(
            serde_json::to_value(&parsed.steps).unwrap(),
            json!([
                { "key": "machine" },
                { "key": "blacksmith", "limit": { "percent": 1 } },
                { "key": "github", "limit": { "percent": 100 } },
                { "key": "github" },
                { "key": "runloft", "spendLimit": { "usd": 5 } },
                { "key": "groundbox", "limit": { "percent": 80 }, "skipped": true },
                { "key": "github", "spendLimit": { "usd": 100000 }, "skipped": true }
            ])
        );
    }

    #[test]
    fn accepts_provider_keys_and_leaves_cap_rules_to_the_api() {
        for key in [
            "future-provider",
            "cloudflare",
            "GitHub",
            "depot",
            "namespace",
            "runs-on",
        ] {
            assert!(parse_step(key).is_ok(), "{key}");
            assert!(parse_step(&format!("{key}:skip")).unwrap().skipped);
            assert_eq!(
                parse_step(&format!("{key}:101%"))
                    .unwrap()
                    .limit
                    .unwrap()
                    .percent,
                101
            );
            assert_eq!(
                parse_step(&format!("{key}:$100001"))
                    .unwrap()
                    .spend_limit
                    .unwrap()
                    .usd,
                100001
            );
        }
        assert_eq!(parse_step("github:0%").unwrap().limit.unwrap().percent, 0);
        assert_eq!(parse_step("github:$0").unwrap().spend_limit.unwrap().usd, 0);
        assert!(args(&["set", "future-provider:80%", "future-provider:$5:skip"]).is_ok());
    }

    #[test]
    fn one_time_limits_parse_round_trip_and_display() {
        let step = parse_step("celesto:$10:once:skip").unwrap();
        assert_eq!(
            step.spend_limit,
            Some(SpendLimit {
                usd: 10,
                once: true
            })
        );
        assert!(step.skipped);
        assert_eq!(
            serde_json::to_value(&step).unwrap(),
            json!({ "key": "celesto", "spendLimit": { "usd": 10, "once": true }, "skipped": true })
        );
        assert_eq!(
            serde_json::to_value(parse_step("celesto:$10").unwrap()).unwrap(),
            json!({ "key": "celesto", "spendLimit": { "usd": 10 } })
        );
        assert!(describe_steps(&[step]).contains("while under $10 total"));
        for bad in [
            "celesto:once",
            "celesto:once:$10",
            "celesto:$10:once:once",
            "github:80%:once",
        ] {
            assert!(parse_step(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn strict_limits_parse_round_trip_and_display() {
        let step = parse_step("github:80%:strict:skip").unwrap();
        assert_eq!(
            step.limit,
            Some(MinutesLimit {
                percent: 80,
                strict: true
            })
        );
        assert_eq!(
            serde_json::to_value(&step).unwrap(),
            json!({ "key": "github", "limit": { "percent": 80, "strict": true }, "skipped": true })
        );
        assert_eq!(
            serde_json::to_value(parse_step("github:80%").unwrap()).unwrap(),
            json!({ "key": "github", "limit": { "percent": 80 } })
        );
        assert!(
            describe_steps(&[step]).contains("while under 80%, skipped while usage is unknown")
        );
        for bad in [
            "github:strict",
            "github:strict:80%",
            "github:80%:strict:strict",
            "celesto:$10:strict",
        ] {
            assert!(parse_step(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn narrowed_machine_steps_round_trip_and_display() {
        let parsed = args(&["set", "machine:personal", "machine:shared:skip"]).unwrap();
        let expected = json!([
            { "key": "machine", "runners": "personal" },
            { "key": "machine", "runners": "shared", "skipped": true }
        ]);
        let body = json!({ "order": { "steps": expected }, "scope": "workspace", "version": "v", "isDefault": false });
        let current = read_current(&body).unwrap();
        assert_eq!(parsed.steps, current.order.steps);
        assert_eq!(
            set_body(&parsed, &current),
            json!({ "steps": expected, "version": "v" })
        );
        assert_eq!(
            serde_json::to_value(&current.order.steps).unwrap(),
            expected
        );
        assert_eq!(
            describe(&current, "Workspace Acme"),
            "Workspace Acme uses the workspace order.\nVersion: v\n  1. Personal runners (machine): when available; on\n  2. Shared runners (machine): when available; skipped"
        );
        assert!(read_current(&json!({ "order": { "steps": [{ "key": "machine", "runners": "unknown" }] }, "scope": "workspace", "version": "v", "isDefault": false })).is_err());
    }

    #[test]
    fn rejects_invalid_caps_and_steps() {
        for value in [
            "",
            " ",
            "provider name",
            "-provider",
            "github:",
            "github:skip:skip",
            "github:1.5%",
            "github:-1%",
            "github:+1%",
            "github:%",
            "github:80%:90%",
            "github:80%:$5",
            "github:$5:80%",
            "github:$1.50",
            "github:$-1",
            "github:$+1",
            "github:$",
            "github:$999999999999999999999999",
            "github:80",
            "github:off",
            "machine:80%",
            "machine:$5",
            "machine:other",
            "machine:personal:shared",
            "machine:shared:shared",
            "machine:personal:80%",
            "machine:shared:$5",
            "machine:shared:skip:skip",
        ] {
            assert!(parse_step(value).is_err(), "{value}");
        }
        assert_eq!(parse_step("github:$1").unwrap().spend_limit.unwrap().usd, 1);
    }

    #[test]
    fn validates_orders_without_disallowing_repeated_hosted_steps() {
        for values in [
            vec!["set"],
            vec!["set", "github:skip", "blacksmith:skip"],
            vec!["set", "machine", "machine:skip", "github"],
            vec!["set", "machine", "machine:personal"],
            vec!["set", "machine:personal", "machine"],
            vec!["set", "machine", "machine:shared"],
            vec!["set", "machine:shared", "machine:shared"],
            vec!["set", "machine:personal:skip", "machine:personal", "github"],
        ] {
            assert!(args(&values).is_err(), "{values:?}");
        }
        assert!(args(&["set", "machine:personal", "machine:shared"]).is_ok());
        assert!(args(&["set", "machine:shared", "machine:personal"]).is_ok());
        assert!(
            args(&[
                "set",
                "blacksmith:50%",
                "github:80%",
                "blacksmith:90%",
                "github"
            ])
            .is_ok()
        );
    }

    #[test]
    fn parses_scopes_and_rejects_options_for_the_wrong_action() {
        let parsed = args(&[
            "set",
            "--workspace=ws_1",
            "github",
            "--repo",
            "acme/web",
            "--version=default",
            "--yes",
        ])
        .unwrap();
        assert_eq!(parsed.workspace.as_deref(), Some("ws_1"));
        assert_eq!(parsed.repo.as_deref(), Some("acme/web"));
        assert_eq!(parsed.version.as_deref(), Some("default"));
        assert!(parsed.yes);
        assert!(args(&["--json"]).unwrap().json);
        assert_eq!(
            args(&["reset", "--repo=acme/web", "-y"]).unwrap().action,
            Action::Reset
        );
        for values in [
            vec!["reset"],
            vec!["set", "github", "--json"],
            vec!["reset", "--repo", "acme/web", "--version", "v"],
            vec!["--yes"],
            vec!["--json=true"],
            vec!["--version", "v"],
            vec!["set", "github", "--yes=false"],
            vec!["list"],
            vec!["--workspace"],
            vec!["--workspace="],
            vec!["--workspace", "--json"],
            vec!["--unknown"],
        ] {
            assert!(args(&values).is_err(), "{values:?}");
        }
        for repo in ["acme", "/web", "acme/", "acme/web/more", "acme/web name"] {
            assert!(args(&["--repo", repo]).is_err(), "{repo}");
        }
    }

    #[test]
    fn prints_steps_in_order_with_caps_and_skip_state() {
        let order = current(
            json!([
                { "key": "machine" },
                { "key": "github", "limit": { "percent": 80 } },
                { "key": "runloft", "spendLimit": { "usd": 5 }, "skipped": true },
                { "key": "github" }
            ]),
            "repository",
            false,
        );
        assert_eq!(
            describe(&order, "acme/web"),
            "acme/web uses the repository order.\nVersion: version-1\n  1. Self-hosted (machine): when available; on\n  2. github: while under 80%; on\n  3. runloft: while under $5/mo; skipped\n  4. github: no cap; on"
        );
    }

    #[test]
    fn identifies_inheritance_and_shows_unknown_providers_by_key() {
        let order = current(json!([{ "key": "future-provider" }]), "workspace", true);
        assert_eq!(
            describe(&order, "acme/web"),
            "acme/web uses the workspace order (default).\nVersion: version-1\n  1. future-provider: no cap; on"
        );
        assert_eq!(
            describe(&order, "Workspace ws_1").lines().next(),
            Some("Workspace ws_1 uses the workspace order (default).")
        );
        assert_eq!(
            serde_json::to_value(&order.order.steps).unwrap(),
            json!([{ "key": "future-provider" }])
        );
    }

    #[test]
    fn encodes_path_and_query_components_separately() {
        assert_eq!(
            order_path("ws_1", None),
            "/api/workspaces/ws_1/runner-order"
        );
        assert_eq!(
            order_path("ws/1", Some("acme/web&other=x")),
            "/api/workspaces/ws%2F1/runner-order?repo=acme%2Fweb%26other%3Dx"
        );
    }

    #[test]
    fn sends_the_read_version_unless_the_user_supplies_one() {
        let current = current(json!([{ "key": "machine" }]), "workspace", true);
        let parsed = args(&["set", "github:80%", "--yes"]).unwrap();
        assert_eq!(
            set_body(&parsed, &current),
            json!({
                "steps": [{ "key": "github", "limit": { "percent": 80 } }],
                "version": "version-1"
            })
        );
        let parsed = args(&["set", "github", "--version", "default"]).unwrap();
        assert_eq!(set_body(&parsed, &current)["version"], "default");
    }

    #[test]
    fn preserves_api_answers_and_explains_conflicts() {
        let answer = json!({ "order": { "steps": [{ "key": "github" }] },
            "scope": "workspace", "version": "v", "isDefault": false,
            "ownOrders": [{ "repository": "acme/web", "repositoryId": 1 }] });
        assert_eq!(
            reply("https://x", Reply::Ok(answer.clone())).unwrap(),
            answer
        );
        let error = reply(
            "https://x",
            Reply::Status(
                409,
                json!({
                    "error": { "code": "RUNNER_ORDER_CHANGED" }
                }),
            ),
        )
        .unwrap_err();
        assert_eq!(error.code, "RUNNER_ORDER_CHANGED");
        assert_eq!(
            error.message,
            "Someone changed the runner order. Run the command again to review their changes before saving."
        );
        let error = reply(
            "https://x",
            Reply::Status(
                403,
                json!({
                    "error": { "code": "FORBIDDEN", "message": "You can't change this order." }
                }),
            ),
        )
        .unwrap_err();
        assert_eq!(
            error.message,
            "Couldn't manage the runner order: You can't change this order (FORBIDDEN)."
        );
        assert!(read_current(&Value::Null).is_err());
    }

    #[test]
    fn prints_invalid_order_messages_and_issue_paths() {
        let error = reply("https://x", Reply::Status(400, json!({
            "error": {
                "code": "RUNNER_ORDER_INVALID",
                "message": "The runner order isn't valid.",
                "details": { "issues": [
                    { "path": ["steps", 0, "limit", "percent"], "message": "Pick a limit from 1 to 100%." },
                    { "path": ["steps", 1, "spendLimit"], "message": "RunsOn has no list prices, so its spend can't be counted." },
                    { "path": [], "message": "Check the order." }
                ] }
            }
        }))).unwrap_err();
        assert_eq!(error.code, "RUNNER_ORDER_INVALID");
        assert_eq!(
            error.to_string(),
            "The runner order isn't valid.\n  steps.0.limit.percent: Pick a limit from 1 to 100%.\n  steps.1.spendLimit: RunsOn has no list prices, so its spend can't be counted.\n  Check the order."
        );
        let error = reply(
            "https://x",
            Reply::Status(
                400,
                json!({ "error": {
            "code": "RUNNER_ORDER_INVALID", "message": "Use a supported provider."
        } }),
            ),
        )
        .unwrap_err();
        assert_eq!(error.to_string(), "Use a supported provider.");
    }
}
