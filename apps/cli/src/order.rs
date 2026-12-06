//! Read and replace the runner order through the dashboard's workspace routes.

use crate::agent_auth::{self, Session};
use crate::api::{self, Reply};
use crate::error::Error;
use crate::ui;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const USAGE: &str = "Usage: relayrunner order [--workspace ID] [--repo OWNER/NAME] [--json]\n       relayrunner order set <step>... [--workspace ID] [--repo OWNER/NAME] [--version V] [--yes]\n       relayrunner order reset --repo OWNER/NAME [--workspace ID] [--yes]\nSteps: provider[:cap][:skip], such as github:80%, runloft:$5 or groundbox:80%:skip. Caps use 1-100% or $1-$100000 in whole dollars. Quote steps containing $ in your shell.";

// RUNNER_KEYS and RUNNER_LABELS in packages/runner-order/src/core.ts, with names from
// packages/providers/src/index.ts. Namespace and RunsOn have no list prices.
const PROVIDERS: &[(&str, &str)] = &[
    ("machine", "Self-hosted"),
    ("github", "GitHub-hosted"),
    ("blacksmith", "Blacksmith"),
    ("depot", "Depot"),
    ("namespace", "Namespace"),
    ("warpbuild", "WarpBuild"),
    ("ubicloud", "Ubicloud"),
    ("boat", "Boat"),
    ("runs-on", "RunsOn"),
    ("starsling", "StarSling"),
    ("monkci", "Monk CI"),
    ("runloft", "Runloft"),
    ("latchkey", "Latchkey"),
    ("berrybox", "BerryBox"),
    ("celesto", "Celesto"),
    ("instabox", "InstaBox"),
    ("lizard", "Lizard"),
    ("groundbox", "Groundbox"),
    ("checklane", "Checklane"),
    ("avrea", "Avrea"),
    ("luxor", "Luxor"),
    ("flamewill", "FlameWill"),
    ("homemade", "Homemade"),
];

#[derive(Debug, Deserialize, Serialize, PartialEq)]
struct MinutesLimit {
    percent: u32,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
struct SpendLimit {
    usd: u32,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Step {
    key: String,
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

fn number(value: &str, max: u32) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok().filter(|n| (1..=max).contains(n))
}

fn parse_step(value: &str) -> Result<Step, Error> {
    let mut parts = value.split(':');
    let key = parts.next().unwrap_or_default();
    if !PROVIDERS.iter().any(|(id, _)| *id == key) {
        return Err(usage(format!(
            "Unknown runner {key:?}. Use one of: {}.",
            PROVIDERS.iter().map(|p| p.0).collect::<Vec<_>>().join(", ")
        )));
    }
    let mut step = Step {
        key: key.into(),
        limit: None,
        spend_limit: None,
        skipped: false,
    };
    for part in parts {
        if part == "skip" && !step.skipped {
            step.skipped = true;
        } else if let Some(percent) = part.strip_suffix('%') {
            if !matches!(key, "github" | "blacksmith" | "groundbox" | "checklane") {
                return Err(usage(format!("{key} doesn't support a minutes cap.")));
            }
            if step.limit.is_some() || step.spend_limit.is_some() {
                return Err(usage("Use only one cap per step."));
            }
            step.limit = Some(MinutesLimit {
                percent: number(percent, 100)
                    .ok_or_else(|| usage("Use a minutes cap from 1% to 100%."))?,
            });
        } else if let Some(usd) = part.strip_prefix('$') {
            if matches!(key, "machine" | "namespace" | "runs-on") {
                return Err(usage(format!("{key} doesn't support a spend cap.")));
            }
            if step.limit.is_some() || step.spend_limit.is_some() {
                return Err(usage("Use only one cap per step."));
            }
            step.spend_limit = Some(SpendLimit {
                usd: number(usd, 100_000).ok_or_else(|| {
                    usage("Use a spend cap from $1 to $100,000 in whole dollars.")
                })?,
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
            if args.steps.iter().filter(|s| s.key == "machine").count() > 1 {
                return Err(usage(
                    "Self-hosted is already in the order. Include machine only once.",
                ));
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
            let label = PROVIDERS
                .iter()
                .find(|(id, _)| *id == step.key)
                .map_or(step.key.as_str(), |(_, label)| *label);
            let cap = if let Some(limit) = &step.limit {
                format!("while under {}%", limit.percent)
            } else if let Some(limit) = &step.spend_limit {
                format!("while under ${}/mo", limit.usd)
            } else if step.key == "machine" {
                "when available".into()
            } else {
                "no cap".into()
            };
            let state = if step.skipped { "skipped" } else { "on" };
            format!("  {}. {label} ({}): {cap}; {state}", i + 1, step.key)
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

#[derive(Deserialize)]
struct Granted {
    id: String,
    name: String,
    #[serde(rename = "canWrite", default)]
    can_write: bool,
}

/// The workspaces this sign-in covers, from GET /api/me.
fn granted(body: &Value) -> Result<Vec<Granted>, Error> {
    serde_json::from_value(body["agent"]["workspaces"].clone()).map_err(|_| {
        Error::new(
            "ORDER_FAILED",
            "The gateway sent an unexpected sign-in response.",
        )
    })
}

/// The workspace to use: the one --workspace names, or the sign-in's only one.
fn pick(choices: Vec<Granted>, requested: Option<&str>) -> Result<Granted, Error> {
    let listing = |choices: &[Granted]| {
        choices
            .iter()
            .map(|w| format!("  {}  {}", w.id, w.name))
            .collect::<Vec<_>>()
            .join("\n")
    };
    if let Some(id) = requested {
        let list = listing(&choices);
        return choices.into_iter().find(|w| w.id == id).ok_or_else(|| {
            Error::new(
                "NO_WORKSPACE_ACCESS",
                format!(
                    "The CLI's sign-in doesn't cover workspace {id}. Add it in Settings › Agents, or use one it covers:\n{list}"
                ),
            )
        });
    }
    match choices.len() {
        0 => Err(Error::new(
            "NO_WORKSPACE_ACCESS",
            "The CLI's sign-in doesn't cover any workspace. Add one in Settings › Agents.",
        )),
        1 => Ok(choices.into_iter().next().expect("one")),
        _ => Err(usage(format!(
            "Name the workspace with --workspace ID:\n{}",
            listing(&choices)
        ))),
    }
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
    let mut session = agent_auth::session(&agent_auth::server()?)?;
    let me = request(&mut session, "GET", "/api/me", None, None)?;
    let chosen = pick(granted(&me)?, args.workspace.as_deref())?;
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
    let changed = request(&mut session, method, &path, ws, body.as_ref())?;
    println!("\n{}", describe(&read_current(&changed)?, &target));
    Ok(())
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
    fn picks_the_workspace_from_the_sign_in() {
        let me = json!({ "user": {}, "agent": { "workspaces": [
            { "id": "w1", "name": "Acme", "canWrite": true },
            { "id": "w2", "name": "Beta", "canWrite": false }
        ] } });
        let both = || granted(&me).unwrap();
        assert_eq!(pick(both(), Some("w2")).unwrap().name, "Beta");
        assert!(!pick(both(), Some("w2")).unwrap().can_write);
        let several = pick(both(), None).err().unwrap().to_string();
        assert!(
            several.contains("--workspace") && several.contains("w1  Acme"),
            "{several}"
        );
        let missing = pick(both(), Some("w3")).err().unwrap().to_string();
        assert!(missing.contains("doesn't cover workspace w3"), "{missing}");
        let one = json!({ "agent": { "workspaces": [{ "id": "w1", "name": "Acme", "canWrite": true }] } });
        assert_eq!(pick(granted(&one).unwrap(), None).unwrap().id, "w1");
        assert!(pick(Vec::new(), None).is_err());
        assert!(granted(&json!({ "user": {} })).is_err());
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
    fn accepts_every_provider_and_only_the_caps_it_supports() {
        for (key, _) in PROVIDERS {
            assert!(parse_step(key).is_ok(), "{key}");
            assert!(parse_step(&format!("{key}:skip")).unwrap().skipped);
            assert_eq!(
                parse_step(&format!("{key}:50%")).is_ok(),
                matches!(*key, "github" | "blacksmith" | "groundbox" | "checklane"),
                "{key} minutes"
            );
            assert_eq!(
                parse_step(&format!("{key}:$1")).is_ok(),
                !matches!(*key, "machine" | "namespace" | "runs-on"),
                "{key} spend"
            );
        }
    }

    #[test]
    fn rejects_invalid_caps_and_steps() {
        for value in [
            "",
            "other",
            "cloudflare",
            "GitHub",
            "github:",
            "github:skip:skip",
            "github:0%",
            "github:101%",
            "github:1.5%",
            "github:-1%",
            "github:+1%",
            "github:%",
            "github:80%:90%",
            "github:80%:$5",
            "github:$5:80%",
            "github:$0",
            "github:$100001",
            "github:$1.50",
            "github:$-1",
            "github:$+1",
            "github:$",
            "github:$999999999999999999999999",
            "github:80",
            "github:off",
            "machine:80%",
            "machine:$5",
            "depot:80%",
            "namespace:$5",
            "runs-on:$5",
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
        ] {
            assert!(args(&values).is_err(), "{values:?}");
        }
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
            "acme/web uses the repository order.\nVersion: version-1\n  1. Self-hosted (machine): when available; on\n  2. GitHub-hosted (github): while under 80%; on\n  3. Runloft (runloft): while under $5/mo; skipped\n  4. GitHub-hosted (github): no cap; on"
        );
    }

    #[test]
    fn identifies_inheritance_and_preserves_unknown_provider_names() {
        let order = current(json!([{ "key": "future-provider" }]), "workspace", true);
        assert_eq!(
            describe(&order, "acme/web"),
            "acme/web uses the workspace order (default).\nVersion: version-1\n  1. future-provider (future-provider): no cap; on"
        );
        assert_eq!(
            describe(&order, "Workspace ws_1").lines().next(),
            Some("Workspace ws_1 uses the workspace order (default).")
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
}
