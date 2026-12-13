//! `relayrunner jobs [id]`: the jobs this machine ran, as the gateway has them (GET
//! /api/machines/me/jobs). Unlike `history`, which reads this computer's own file, these come with
//! GitHub's steps and, for a failed job, why it failed. The Mac app's runner window reads them
//! with `--json`. `--workspace` lists every job in a workspace instead, wherever it ran, through
//! the dashboard's routes (GET /api/runs/jobs) with the CLI's agent sign-in, like `order`.

use crate::agent_auth::{self, Session};
use crate::api::{self, Reply};
use crate::credentials::Credentials;
use crate::error::Error;
use crate::history::{ago, duration, now_ms};
use crate::share;
use serde_json::{Value, json};

const USAGE: &str = "Usage: relayrunner jobs [--workspace [ID]] [--json] [--limit N] [--before MS] \
[--repo OWNER/NAME] [--workflow NAME] [--result succeeded|failed|canceled] [--since MS] | \
relayrunner jobs <id> [--workspace [ID]] [--json]";

/// How far back a workspace's list reaches when `--since` doesn't say, like a machine's.
const WEEK_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT: usize = 50;

const RESULTS: [&str; 3] = ["succeeded", "failed", "canceled"];

#[derive(Default)]
struct Args {
    json: bool,
    limit: Option<u32>,
    before: Option<u64>,
    repo: Option<String>,
    workflow: Option<String>,
    result: Option<String>,
    since: Option<u64>,
    id: Option<u64>,
    /// `--workspace`, with the workspace's id when it names one.
    workspace: Option<Option<String>>,
}

fn parse(args: &[String]) -> Result<Args, Error> {
    let invalid = |message: String| Error::new("INVALID_ARGUMENT", message);
    let mut parsed = Args::default();
    let mut rest = args.iter().peekable();
    let ms = |value: Option<&String>, flag: &str| {
        value
            .and_then(|n| n.parse().ok())
            .filter(|n| *n > 0)
            .ok_or_else(|| invalid(format!("{flag} takes a time in ms.")))
    };
    let name = |value: Option<&String>, flag: &str| {
        value
            .filter(|value| !value.is_empty())
            .cloned()
            .ok_or_else(|| invalid(format!("{flag} takes a name.")))
    };
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--json" => parsed.json = true,
            // A bare number after it is a job id, so `jobs --workspace 123` shows job 123.
            "--workspace" => {
                parsed.workspace = Some(
                    rest.next_if(|v| !v.starts_with('-') && v.parse::<u64>().is_err())
                        .cloned(),
                );
            }
            other if other.starts_with("--workspace=") => {
                let id = &other["--workspace=".len()..];
                if id.is_empty() {
                    return Err(invalid("--workspace= takes a workspace id.".into()));
                }
                parsed.workspace = Some(Some(id.to_string()));
            }
            "--limit" => {
                parsed.limit = Some(
                    rest.next()
                        .and_then(|n| n.parse().ok())
                        .filter(|n| (1..=100).contains(n))
                        .ok_or_else(|| invalid("--limit takes a number from 1 to 100.".into()))?,
                );
            }
            "--before" => parsed.before = Some(ms(rest.next(), arg)?),
            "--since" => parsed.since = Some(ms(rest.next(), arg)?),
            "--repo" => parsed.repo = Some(name(rest.next(), arg)?),
            "--workflow" => parsed.workflow = Some(name(rest.next(), arg)?),
            "--result" => {
                parsed.result = Some(
                    rest.next()
                        .filter(|value| RESULTS.contains(&value.as_str()))
                        .cloned()
                        .ok_or_else(|| {
                            invalid("--result takes succeeded, failed or canceled.".into())
                        })?,
                );
            }
            other if parsed.id.is_none() && !other.starts_with('-') => {
                parsed.id = Some(
                    other
                        .parse()
                        .ok()
                        .filter(|n| *n > 0)
                        .ok_or_else(|| invalid(format!("{other:?} isn't a job id. {USAGE}")))?,
                );
            }
            other => return Err(invalid(format!("Unknown option {other:?}. {USAGE}"))),
        }
    }
    Ok(parsed)
}

enum Got {
    Ok(Value),
    NotFound,
}

fn get(credentials: &Credentials, path: &str) -> Result<Got, Error> {
    let server = &credentials.server;
    let failed =
        |reason: String| Error::new("JOBS_FAILED", format!("Couldn't read jobs: {reason}."));
    match api::call_as_machine(credentials, "GET", path, None) {
        Reply::Ok(body) => Ok(Got::Ok(body)),
        Reply::Revoked => Err(share::revoked(&credentials.machine.name)),
        Reply::Status(404, body) if body["error"]["code"] == "NOT_FOUND" => Ok(Got::NotFound),
        Reply::Status(404 | 405, _) => Err(failed(format!(
            "{server} doesn't share jobs with machines yet"
        ))),
        Reply::Status(status, body) => Err(failed(api::failure_reason(server, status, &body))),
        Reply::Unreachable(reason) => Err(failed(reason)),
    }
}

/// `machine`: this machine's sign-in, read only when the jobs are the machine's.
pub fn command(
    args: &[String],
    machine: impl FnOnce() -> Result<Credentials, Error>,
) -> Result<(), Error> {
    let args = parse(args)?;
    if let Some(workspace) = &args.workspace {
        return in_workspace(workspace.as_deref(), &args);
    }
    let credentials = machine()?;
    match args.id {
        Some(id) => show(&credentials, id, args.json),
        None => list(&credentials, &args),
    }
}

/// The list's query string, without the `?`.
fn query(args: &Args) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    let pairs = [
        ("limit", args.limit.map(|n| n.to_string())),
        ("before", args.before.map(|n| n.to_string())),
        ("since", args.since.map(|n| n.to_string())),
        ("repo", args.repo.clone()),
        ("workflow", args.workflow.clone()),
        ("result", args.result.clone()),
    ];
    for (key, value) in pairs {
        if let Some(value) = value {
            query.append_pair(key, &value);
        }
    }
    query.finish()
}

fn list(credentials: &Credentials, args: &Args) -> Result<(), Error> {
    let query = query(args);
    let path = match query.is_empty() {
        true => "/api/machines/me/jobs".to_string(),
        false => format!("/api/machines/me/jobs?{query}"),
    };
    let page = match get(credentials, &path)? {
        Got::Ok(page) => page,
        Got::NotFound => json!({ "jobs": [], "next": null }),
    };
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&page).expect("serializes")
        );
        return Ok(());
    }
    let now = now_ms();
    for job in page["active"].as_array().into_iter().flatten() {
        let (what, since) = match job["startedAt"].as_u64() {
            Some(at) => ("running", at),
            None => ("waiting", job["queuedAt"].as_u64().unwrap_or(now)),
        };
        println!(
            "▸ {:<12}  {:<40}  {:>8}  {:>8}  {}",
            job["id"],
            title(job).chars().take(40).collect::<String>(),
            what,
            duration(now.saturating_sub(since)),
            job["repo"].as_str().unwrap_or(""),
        );
    }
    let jobs = page["jobs"].as_array().cloned().unwrap_or_default();
    if jobs.is_empty() {
        println!(
            "The gateway has no finished jobs from {} in the last week{}.",
            credentials.machine.name,
            if query.is_empty() { "" } else { " that match" }
        );
        return Ok(());
    }
    for job in &jobs {
        let ran = span(&job["startedAt"], &job["completedAt"])
            .map(duration)
            .unwrap_or_default();
        let when = job["completedAt"]
            .as_u64()
            .map(|at| ago(now.saturating_sub(at)))
            .unwrap_or_default();
        println!(
            "{} {:<12}  {:<40}  {:>8}  {:>8}  {}",
            mark(job["conclusion"].as_str()),
            job["id"],
            title(job).chars().take(40).collect::<String>(),
            ran,
            when,
            job["repo"].as_str().unwrap_or(""),
        );
    }
    if let Some(next) = page["next"].as_u64() {
        println!("\nOlder jobs: relayrunner jobs --before {next}");
    }
    println!("Steps for one job: relayrunner jobs <id>");
    Ok(())
}

/// One job with its steps and, when it failed, why. `--json` prints `{job, steps, failure}`.
fn show(credentials: &Credentials, id: u64, json: bool) -> Result<(), Error> {
    let not_here = || {
        Error::new(
            "NOT_FOUND",
            format!(
                "Job {id} didn't run on {}, or it's older than a week.",
                credentials.machine.name
            ),
        )
    };
    let Got::Ok(detail) = get(credentials, &format!("/api/machines/me/jobs/{id}"))? else {
        return Err(not_here());
    };
    // The gateway sends a failed job's failure with it. One that doesn't yet has it on its own.
    let failure = match detail.get("failure") {
        Some(failure) => failure.clone(),
        None if detail["job"]["conclusion"] == "failure" => {
            match get(credentials, &format!("/api/machines/me/jobs/{id}/failure"))? {
                Got::Ok(failure) => failure,
                Got::NotFound => Value::Null,
            }
        }
        None => Value::Null,
    };
    if json {
        let out = json!({ "job": detail["job"], "steps": detail["steps"], "failure": failure });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).expect("serializes")
        );
        return Ok(());
    }
    let job = &detail["job"];
    println!("{} {}", mark(job["conclusion"].as_str()), title(job));
    println!(
        "  {}  {}",
        job["repo"].as_str().unwrap_or(""),
        job["url"].as_str().unwrap_or("")
    );
    print_steps(&detail["steps"]);
    print_failure(&failure);
    Ok(())
}

fn in_workspace(requested: Option<&str>, args: &Args) -> Result<(), Error> {
    let mut session = agent_auth::session(&agent_auth::server()?)?;
    let Got::Ok(me) = agent_get(&mut session, "/api/me", None)? else {
        return Err(failed(
            "the gateway didn't answer who the CLI is signed in as".into(),
        ));
    };
    let workspace = agent_auth::pick(agent_auth::granted(&me)?, requested)?;
    let mut get = |path: &str| agent_get(&mut session, path, Some(&workspace.id));
    match args.id {
        Some(id) => show_in_workspace(&mut get, &workspace.name, id, args.json),
        None => list_in_workspace(&mut get, &workspace.name, args),
    }
}

fn failed(reason: String) -> Error {
    Error::new("JOBS_FAILED", format!("Couldn't read jobs: {reason}."))
}

fn agent_get(session: &mut Session, path: &str, workspace: Option<&str>) -> Result<Got, Error> {
    let server = session.server.clone();
    match agent_auth::call(session, "GET", path, workspace, None)? {
        Reply::Ok(body) => Ok(Got::Ok(body)),
        Reply::Status(404, body) if body["error"]["code"] == "NOT_FOUND" => Ok(Got::NotFound),
        Reply::Status(status, body) => Err(failed(api::failure_reason(&server, status, &body))),
        Reply::Unreachable(reason) => Err(failed(reason)),
        Reply::Revoked => Err(failed("the CLI's sign-in was revoked".into())),
    }
}

/// The workspace list's query string: its window and the filters the gateway applies itself.
/// `--repo`, `--result` and `--limit` are applied here.
fn workspace_query(args: &Args, now: u64) -> String {
    let to = args.before.unwrap_or(now);
    let from = args.since.unwrap_or(to.saturating_sub(WEEK_MS));
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("from", &from.to_string());
    query.append_pair("to", &to.to_string());
    if let Some(workflow) = &args.workflow {
        query.append_pair("workflow", workflow);
    }
    query.finish()
}

/// Whether a job matches `--repo`, `--workflow` and `--result`.
fn matches(job: &Value, args: &Args) -> bool {
    let repo = args
        .repo
        .as_deref()
        .is_none_or(|repo| job["repository"] == repo);
    let workflow = args
        .workflow
        .as_deref()
        .is_none_or(|w| job["workflow"] == w);
    let result = args.result.as_deref().is_none_or(|result| {
        let conclusion = job["conclusion"].as_str();
        match result {
            "succeeded" => conclusion == Some("success"),
            "failed" => matches!(conclusion, Some("failure" | "timed_out")),
            _ => conclusion == Some("cancelled"),
        }
    });
    repo && workflow && result
}

fn list_in_workspace(
    get: &mut impl FnMut(&str) -> Result<Got, Error>,
    workspace: &str,
    args: &Args,
) -> Result<(), Error> {
    let now = now_ms();
    let Got::Ok(report) = get(&format!("/api/runs/jobs?{}", workspace_query(args, now)))? else {
        return Err(failed("the gateway has no jobs list".into()));
    };
    let limit = args.limit.map_or(DEFAULT_LIMIT, |n| n as usize);
    let mut jobs: Vec<Value> = report["jobs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|job| matches(job, args))
        .cloned()
        .collect();
    let more = jobs.len() > limit || report["truncated"] == true;
    jobs.truncate(limit);
    // Older ones: the page's oldest finish, as `--before`.
    let next = more
        .then(|| jobs.last().and_then(|job| job["completedAt"].as_u64()))
        .flatten();
    // Running and queued jobs only belong on the first page.
    let active: Vec<Value> = match args.before {
        Some(_) => Vec::new(),
        None => match get("/api/runs/live")? {
            Got::Ok(live) => ["running", "queued"]
                .iter()
                .flat_map(|key| live[key].as_array().cloned().unwrap_or_default())
                // With --result set, unfinished jobs don't match it.
                .filter(|job| matches(job, args))
                .collect(),
            Got::NotFound => Vec::new(),
        },
    };
    if args.json {
        let out = json!({ "workspace": workspace, "active": active, "jobs": jobs, "next": next });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).expect("serializes")
        );
        return Ok(());
    }
    let runners: std::collections::HashMap<&str, &str> = report["environments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|env| Some((env["key"].as_str()?, env["label"].as_str()?)))
        .collect();
    let runner = |job: &Value| {
        let key = job["environment"].as_str().unwrap_or("");
        runners
            .get(key)
            .copied()
            .unwrap_or(key)
            .chars()
            .take(24)
            .collect::<String>()
    };
    for job in &active {
        let (what, since) = match job["startedAt"].as_u64() {
            Some(at) => ("running", at),
            None => ("waiting", job["queuedAt"].as_u64().unwrap_or(now)),
        };
        println!(
            "▸ {:<12}  {:<40}  {:>8}  {:>8}  {}",
            job["id"],
            title(job).chars().take(40).collect::<String>(),
            what,
            duration(now.saturating_sub(since)),
            job["repository"].as_str().unwrap_or(""),
        );
    }
    if jobs.is_empty() {
        println!("{workspace} has no finished jobs in this window that match.");
        return Ok(());
    }
    for job in &jobs {
        let ran = span(&job["startedAt"], &job["completedAt"])
            .map(duration)
            .unwrap_or_default();
        let when = job["completedAt"]
            .as_u64()
            .map(|at| ago(now.saturating_sub(at)))
            .unwrap_or_default();
        println!(
            "{} {:<12}  {:<40}  {:>8}  {:>8}  {:<24}  {}",
            mark(job["conclusion"].as_str()),
            job["id"],
            title(job).chars().take(40).collect::<String>(),
            ran,
            when,
            runner(job),
            job["repository"].as_str().unwrap_or(""),
        );
    }
    if let Some(next) = next {
        println!("\nOlder jobs: relayrunner jobs --workspace --before {next}");
    }
    println!("Steps for one job: relayrunner jobs <id> --workspace");
    Ok(())
}

/// One of the workspace's jobs: its steps and, when it failed, why. `--json` prints `{steps, failure}`.
fn show_in_workspace(
    get: &mut impl FnMut(&str) -> Result<Got, Error>,
    workspace: &str,
    id: u64,
    json: bool,
) -> Result<(), Error> {
    let Got::Ok(steps) = get(&format!("/api/runs/jobs/{id}/steps"))? else {
        return Err(Error::new(
            "NOT_FOUND",
            format!("Job {id} isn't one of {workspace}'s, or it's older than the gateway keeps."),
        ));
    };
    // Only a failed job has one; a job that didn't fail answers 404.
    let failure = match get(&format!("/api/runs/jobs/{id}/failure"))? {
        Got::Ok(failure) => failure,
        Got::NotFound => Value::Null,
    };
    if json {
        let out = json!({ "id": id, "steps": steps["steps"], "failure": failure });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).expect("serializes")
        );
        return Ok(());
    }
    println!("Job {id}");
    print_steps(&steps["steps"]);
    print_failure(&failure);
    Ok(())
}

fn print_steps(steps: &Value) {
    match steps.as_array() {
        Some(steps) if !steps.is_empty() => {
            println!();
            for step in steps {
                let took = span(&step["startedAt"], &step["completedAt"])
                    .map(duration)
                    .unwrap_or_default();
                println!(
                    "  {} {:<48} {:>8}",
                    mark(step["conclusion"].as_str()),
                    step["name"].as_str().unwrap_or(""),
                    took
                );
            }
        }
        Some(_) => {}
        None => println!("\n  GitHub no longer has this job's steps."),
    }
}

fn print_failure(failure: &Value) {
    if failure.is_null() {
        return;
    }
    if let Some(step) = failure["failedStep"].as_str() {
        println!("\nFailed at {step}");
    }
    for note in failure["annotations"].as_array().into_iter().flatten() {
        println!("  {}", note.as_str().unwrap_or(""));
    }
    if let Some(log) = failure["log"].as_array() {
        println!();
        for line in log {
            println!("  {}", line.as_str().unwrap_or(""));
        }
    }
}

fn title(job: &Value) -> String {
    let name = job["name"].as_str().unwrap_or("Job");
    match job["workflow"].as_str() {
        Some(workflow) => format!("{workflow} › {name}"),
        None => name.to_string(),
    }
}

fn span(from: &Value, to: &Value) -> Option<u64> {
    Some(to.as_u64()?.saturating_sub(from.as_u64()?))
}

fn mark(conclusion: Option<&str>) -> &'static str {
    match conclusion {
        Some("success") => "✓",
        Some("failure" | "timed_out") => "✕",
        Some("cancelled" | "skipped") => "–",
        _ => "•",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Result<Args, Error> {
        parse(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn reads_a_page_or_a_job() {
        let page = args(&["--json", "--limit", "20", "--before", "1700000000000"]).unwrap();
        assert!(page.json && page.id.is_none());
        assert_eq!(
            (page.limit, page.before),
            (Some(20), Some(1_700_000_000_000))
        );
        assert_eq!(args(&["123", "--json"]).unwrap().id, Some(123));
        assert!(args(&["--limit", "0"]).is_err());
        assert!(args(&["--limit", "101"]).is_err());
        assert!(args(&["nope"]).is_err());
        assert!(args(&["1", "2"]).is_err());
    }

    #[test]
    fn filters_a_page() {
        let filtered = args(&[
            "--repo",
            "acme/app",
            "--workflow",
            "CI & deploy",
            "--result",
            "failed",
            "--since",
            "1700000000000",
        ])
        .unwrap();
        assert_eq!(
            query(&filtered),
            "since=1700000000000&repo=acme%2Fapp&workflow=CI+%26+deploy&result=failed"
        );
        assert_eq!(query(&args(&[]).unwrap()), "");
        assert!(args(&["--result", "maybe"]).is_err());
        assert!(args(&["--repo"]).is_err());
    }

    #[test]
    fn reads_a_workspace_by_flag_or_id() {
        assert_eq!(args(&["--workspace"]).unwrap().workspace, Some(None));
        let named = args(&["--workspace", "ws_1", "--json"]).unwrap();
        assert_eq!(named.workspace, Some(Some("ws_1".into())));
        assert!(named.json);
        // A number after it is a job, not a workspace.
        let job = args(&["--workspace", "123"]).unwrap();
        assert_eq!((job.workspace, job.id), (Some(None), Some(123)));
        assert_eq!(
            args(&["--workspace=ws_2"]).unwrap().workspace,
            Some(Some("ws_2".into()))
        );
        assert!(args(&["--workspace="]).is_err());
        assert_eq!(args(&[]).unwrap().workspace, None);
    }

    #[test]
    fn asks_the_workspace_for_a_window_and_filters_the_rest() {
        let now = 10 * WEEK_MS;
        assert_eq!(
            workspace_query(&args(&[]).unwrap(), now),
            format!("from={}&to={now}", 9 * WEEK_MS)
        );
        let page = args(&["--before", "5000", "--since", "1000", "--workflow", "CI"]).unwrap();
        assert_eq!(workspace_query(&page, now), "from=1000&to=5000&workflow=CI");

        let failed = args(&["--repo", "acme/app", "--result", "failed"]).unwrap();
        let job = |repo: &str, conclusion: Option<&str>| json!({ "repository": repo, "workflow": "CI", "conclusion": conclusion });
        assert!(matches(&job("acme/app", Some("timed_out")), &failed));
        assert!(!matches(&job("acme/app", Some("success")), &failed));
        assert!(!matches(&job("acme/web", Some("failure")), &failed));
        // A job still going has no result, so --result leaves it out.
        assert!(!matches(&job("acme/app", None), &failed));
        assert!(matches(&job("acme/app", None), &args(&[]).unwrap()));
    }

    #[test]
    fn names_a_job_by_workflow_and_name() {
        assert_eq!(
            title(&json!({ "name": "test", "workflow": "CI" })),
            "CI › test"
        );
        assert_eq!(title(&json!({ "name": "test", "workflow": null })), "test");
        assert_eq!(span(&json!(1000), &json!(4000)), Some(3000));
        assert_eq!(span(&json!(null), &json!(4000)), None);
    }
}
