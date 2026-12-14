//! Signs the CLI in as an agent with the OAuth device grant (docs/agent-device-sign-in.md), for
//! commands that read or change a workspace's settings, such as `relayrunner order`. The tokens
//! live in `agent.json` beside `machine.json`. The machine token can't change settings, and the
//! person picks the workspaces and allows changes in Settings › Agents. On a runner whose jobs
//! use the host, sign-in warns that those jobs can read it.

use crate::api::{self, Reply};
use crate::credentials;
use crate::error::Error;
use crate::{login, ui};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const SCOPE: &str = "workspace:read offline_access";
/// The agent API's audience, which the gateway checks on every agent token.
const DEFAULT_RESOURCE: &str = "https://agents.relayrunner.app/mcp";
const DEFAULT_SERVER: &str = "https://app.relayrunner.dev";
/// Refresh this long before the access token expires, so a request doesn't race the expiry.
const EXPIRY_MARGIN_SECS: u64 = 60;
/// The header that picks the workspace when the grant covers several.
const WORKSPACE_HEADER: &str = "x-relayrunner-workspace";

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
pub struct Session {
    pub server: String,
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: String,
    /// Unix seconds.
    pub expires_at: u64,
}

impl Session {
    fn fresh(&self, now: u64) -> bool {
        !self.access_token.is_empty() && now + EXPIRY_MARGIN_SECS < self.expires_at
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn path() -> PathBuf {
    credentials::home().join("agent.json")
}

fn resource() -> String {
    std::env::var("RELAYRUNNER_AGENTS_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_RESOURCE.to_string())
}

/// RELAYRUNNER_URL wins; otherwise the gateway this CLI last signed in to as an agent.
pub fn server() -> Result<String, Error> {
    let env = std::env::var("RELAYRUNNER_URL")
        .ok()
        .filter(|s| !s.is_empty());
    let saved = read_from(&path()).map(|s| s.server);
    credentials::normalize_server(env.or(saved).as_deref().unwrap_or(DEFAULT_SERVER))
}

fn read_from(path: &Path) -> Option<Session> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Session>(&text)
        .ok()
        .filter(|s| !s.client_id.is_empty())
}

fn save_to(path: &Path, session: &Session) -> Result<(), Error> {
    let value = serde_json::to_value(session).expect("serializes");
    credentials::write_to(path, &value).map_err(|e| {
        Error::new(
            "AGENT_SIGN_IN_FAILED",
            format!("Couldn't save the sign-in to {}: {e}.", path.display()),
        )
    })
}

/// An OAuth endpoint's answer. Unlike `api::call`, a 4xx keeps its body, whose `error` says what
/// to do next (RFC 6749 §5.2, RFC 8628 §3.5).
enum Answer {
    Ok(Value),
    Failed(u16, Value),
    Unreachable(String),
}

fn post_form(server: &str, path: &str, params: &[(&str, &str)]) -> Answer {
    let url = format!("{}{path}", server.trim_end_matches('/'));
    let body: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params)
        .finish();
    let request = ureq::http::Request::builder()
        .method("POST")
        .uri(&url)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("accept", "application/json")
        .body(body)
        .expect("valid request");
    match api::agent().run(request) {
        Ok(mut response) => {
            let status = response.status().as_u16();
            let json = response
                .body_mut()
                .read_json::<Value>()
                .unwrap_or(Value::Null);
            if (200..300).contains(&status) {
                Answer::Ok(json)
            } else {
                Answer::Failed(status, json)
            }
        }
        Err(e) => Answer::Unreachable(format!("couldn't reach {server} ({e})")),
    }
}

fn oauth_error(body: &Value) -> Option<&str> {
    body["error"].as_str()
}

fn describe_failure(server: &str, status: u16, body: &Value) -> String {
    match (body["error_description"].as_str(), oauth_error(body)) {
        (Some(text), _) if !text.is_empty() => text.trim_end_matches('.').to_string(),
        (_, Some(code)) => code.to_string(),
        _ => api::failure_reason(server, status, body),
    }
}

/// Builds the session a token response describes. A refresh may leave out the refresh token, in
/// which case the old one stays.
fn session_from(
    server: &str,
    client_id: &str,
    body: &Value,
    previous_refresh: Option<&str>,
    now: u64,
) -> Option<Session> {
    let access_token = body["access_token"].as_str().filter(|t| !t.is_empty())?;
    let refresh_token = body["refresh_token"]
        .as_str()
        .filter(|t| !t.is_empty())
        .or(previous_refresh)?;
    let expires_in = body["expires_in"].as_u64().unwrap_or(900);
    Some(Session {
        server: server.to_string(),
        client_id: client_id.to_string(),
        access_token: access_token.to_string(),
        refresh_token: refresh_token.to_string(),
        expires_at: now + expires_in,
    })
}

fn sign_in_failed(reason: impl Into<String>) -> Error {
    Error::new(
        "AGENT_SIGN_IN_FAILED",
        format!("Couldn't sign in: {}.", reason.into()),
    )
}

fn register(server: &str) -> Result<String, Error> {
    let body = json!({
        "client_name": "RelayRunner CLI",
        "token_endpoint_auth_method": "none",
        "grant_types": [DEVICE_GRANT, "refresh_token"],
        "response_types": []
    });
    match api::call(
        server,
        "POST",
        "/api/auth/oauth2/register",
        None,
        Some(&body),
    ) {
        Reply::Ok(body) => body["client_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| sign_in_failed(format!("{server} sent no client id"))),
        Reply::Revoked => Err(sign_in_failed("registering the CLI was refused (HTTP 401)")),
        Reply::Status(status, body) => {
            Err(sign_in_failed(api::failure_reason(server, status, &body)))
        }
        Reply::Unreachable(reason) => Err(sign_in_failed(reason)),
    }
}

/// What the person sees while the CLI waits for approval. Everything goes to stderr, so
/// `--json` output stays parseable.
fn show_code(url: &str, code: &str) {
    eprintln!(
        "\nTo let this CLI read and change your workspace settings, open:\n\n  {url}\n\nConfirm the code {code} matches the one in your browser, then pick the workspaces it may use.\nTo let it change settings, turn on Allow changes for it in Settings › Agents.\n"
    );
    login::open_browser(url);
}

/// Intel Macs always run jobs on the host, and Linux does until `relayrunner sandbox setup`, so a
/// saved runner sign-in there means jobs can read `agent.json`. Apple silicon and sandboxed Linux
/// run them apart unless connected with --no-isolated or --macos, which isn't recorded, so they
/// get no warning.
fn runner_warning(
    machine_file: &Path,
    os: &str,
    arch: &str,
    sandboxed: bool,
) -> Option<&'static str> {
    if !machine_file.try_exists().unwrap_or(true) {
        return None;
    }
    ((os == "linux" && !sandboxed) || (os == "macos" && arch == "x86_64")).then_some(
        "Warning: This machine runs jobs on the host, so they can use the CLI's sign-in once Allow changes is on. Turn Allow changes off or disconnect in Settings › Agents.",
    )
}

/// The device-grant sign-in: ask for a code, show it, and poll until the person approves it.
/// `saved` is the client id from an earlier sign-in, reused so the new grant replaces the old one.
fn sign_in(file: &Path, server: &str, saved: Option<&str>) -> Result<Session, Error> {
    let client_id = match saved {
        Some(id) => id.to_string(),
        None => register(server)?,
    };
    let code = match post_form(
        server,
        "/api/auth/device/code",
        &[
            ("client_id", &client_id),
            ("scope", SCOPE),
            ("resource", &resource()),
        ],
    ) {
        Answer::Ok(body) => body,
        // The server no longer knows the saved client: register a new one.
        Answer::Failed(_, body)
            if saved.is_some() && oauth_error(&body) == Some("invalid_client") =>
        {
            return sign_in(file, server, None);
        }
        Answer::Failed(status, body) => {
            return Err(sign_in_failed(describe_failure(server, status, &body)));
        }
        Answer::Unreachable(reason) => return Err(sign_in_failed(reason)),
    };
    let field = |key: &str| code[key].as_str().filter(|s| !s.is_empty());
    let (Some(device_code), Some(user_code), Some(url)) = (
        field("device_code"),
        field("user_code"),
        field("verification_uri_complete").or_else(|| field("verification_uri")),
    ) else {
        return Err(sign_in_failed(format!("{server} sent an unexpected code")));
    };
    let expires = Instant::now()
        + Duration::from_secs(
            code["expires_in"]
                .as_u64()
                .filter(|n| *n > 0)
                .unwrap_or(900),
        );
    let mut interval =
        Duration::from_secs(code["interval"].as_u64().filter(|n| *n > 0).unwrap_or(5));
    show_code(url, user_code);
    ui::spinner("Waiting for approval in the browser");

    let expired = || {
        Error::new(
            "EXPIRED",
            "The sign-in code expired before it was approved.",
        )
    };
    loop {
        if Instant::now() >= expires {
            ui::stop_spinner("The code expired", false);
            return Err(expired());
        }
        std::thread::sleep(interval);
        match post_form(
            server,
            "/api/auth/oauth2/token",
            &[
                ("grant_type", DEVICE_GRANT),
                ("device_code", device_code),
                ("client_id", &client_id),
            ],
        ) {
            Answer::Ok(body) => {
                let session = session_from(server, &client_id, &body, None, now())
                    .ok_or_else(|| sign_in_failed("the gateway sent no tokens"))?;
                save_to(file, &session)?;
                ui::stop_spinner("Signed in", true);
                if let Some(warning) = runner_warning(
                    &file.with_file_name("machine.json"),
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    crate::isolated::linux::sandbox_registered(),
                ) {
                    eprintln!("{warning}");
                }
                return Ok(session);
            }
            // A network blip or a server error: try again on the next tick.
            Answer::Unreachable(_) => {}
            Answer::Failed(status, body) => match oauth_error(&body) {
                Some("authorization_pending") => {}
                Some("slow_down") => interval += Duration::from_secs(5),
                Some("access_denied") => {
                    ui::stop_spinner("Denied", false);
                    return Err(Error::new(
                        "DENIED",
                        "The sign-in was denied in the browser.",
                    ));
                }
                Some("expired_token") => {
                    ui::stop_spinner("The code expired", false);
                    return Err(expired());
                }
                _ if status >= 500 => {}
                _ => {
                    ui::stop_spinner("Sign-in failed", false);
                    return Err(sign_in_failed(describe_failure(server, status, &body)));
                }
            },
        }
    }
}

enum Refreshed {
    Ok(Session),
    /// The grant is gone (disconnected, or no workspace left): sign in again.
    Ended,
}

fn refresh(file: &Path, session: &Session) -> Result<Refreshed, Error> {
    let resource = resource();
    match post_form(
        &session.server,
        "/api/auth/oauth2/token",
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &session.refresh_token),
            ("client_id", &session.client_id),
            ("resource", &resource),
        ],
    ) {
        Answer::Ok(body) => {
            let next = session_from(
                &session.server,
                &session.client_id,
                &body,
                Some(&session.refresh_token),
                now(),
            )
            .ok_or_else(|| sign_in_failed("the gateway sent no tokens"))?;
            save_to(file, &next)?;
            Ok(Refreshed::Ok(next))
        }
        Answer::Failed(_, body)
            if matches!(oauth_error(&body), Some("invalid_grant" | "invalid_client")) =>
        {
            // Another command may have refreshed first, which retires the token this one read.
            match read_from(file) {
                Some(now)
                    if now.refresh_token != session.refresh_token
                        && now.server == session.server =>
                {
                    Ok(Refreshed::Ok(now))
                }
                _ => Ok(Refreshed::Ended),
            }
        }
        Answer::Failed(status, body) => Err(sign_in_failed(describe_failure(
            &session.server,
            status,
            &body,
        ))),
        Answer::Unreachable(reason) => Err(sign_in_failed(reason)),
    }
}

/// A usable session for `server`: `saved` when it's still fresh (unless `rejected`, after the
/// gateway refused its access token), else refreshed, else a new sign-in.
fn usable(
    file: &Path,
    server: &str,
    saved: Option<Session>,
    rejected: bool,
) -> Result<Session, Error> {
    match saved.filter(|s| s.server == server) {
        Some(s) if !rejected && s.fresh(now()) => Ok(s),
        Some(s) => match refresh(file, &s)? {
            Refreshed::Ok(next) => Ok(next),
            Refreshed::Ended => sign_in(file, server, Some(&s.client_id)),
        },
        None => sign_in(file, server, None),
    }
}

/// The saved sign-in for `server`, refreshed or replaced as needed.
pub fn session(server: &str) -> Result<Session, Error> {
    let file = path();
    usable(&file, server, read_from(&file), false)
}

/// One request to the gateway as the agent, naming `workspace` when given. A 401 refreshes or
/// signs in once and retries, so an expired or disconnected sign-in recovers on its own.
pub fn call(
    session: &mut Session,
    method: &str,
    path: &str,
    workspace: Option<&str>,
    body: Option<&Value>,
) -> Result<Reply, Error> {
    call_in(&self::path(), session, method, path, workspace, body)
}

fn call_in(
    file: &Path,
    session: &mut Session,
    method: &str,
    path: &str,
    workspace: Option<&str>,
    body: Option<&Value>,
) -> Result<Reply, Error> {
    let send = |s: &Session| {
        let headers: Vec<(&str, &str)> = workspace
            .map(|w| (WORKSPACE_HEADER, w))
            .into_iter()
            .collect();
        api::call_with_headers(
            &s.server,
            method,
            path,
            Some(&s.access_token),
            &headers,
            body,
        )
    };
    let first = send(session);
    if !matches!(first, Reply::Revoked) {
        return Ok(first);
    }
    *session = usable(file, &session.server.clone(), Some(session.clone()), true)?;
    Ok(send(session))
}

#[derive(Deserialize)]
pub struct Granted {
    pub id: String,
    pub name: String,
    #[serde(rename = "canWrite", default)]
    pub can_write: bool,
}

/// The saved sign-in and the workspace a command works on: the one `--workspace` names
/// (`requested`), or the sign-in's only one.
pub fn workspace_session(requested: Option<&str>) -> Result<(Session, Granted), Error> {
    let mut session = session(&server()?)?;
    let server = session.server.clone();
    let me = match call(&mut session, "GET", "/api/me", None, None)? {
        Reply::Ok(body) => body,
        Reply::Status(status, body) => {
            return Err(sign_in_failed(api::failure_reason(&server, status, &body)));
        }
        Reply::Unreachable(reason) => return Err(sign_in_failed(reason)),
        Reply::Revoked => return Err(sign_in_failed("the sign-in was revoked")),
    };
    let workspace = pick(granted(&me)?, requested)?;
    Ok((session, workspace))
}

/// The workspaces this sign-in covers, from GET /api/me.
fn granted(body: &Value) -> Result<Vec<Granted>, Error> {
    serde_json::from_value(body["agent"]["workspaces"].clone())
        .map_err(|_| sign_in_failed("the gateway sent an unexpected sign-in response"))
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
        _ => Err(Error::new(
            "USAGE",
            format!(
                "Name the workspace with --workspace ID:\n{}",
                listing(&choices)
            ),
        )),
    }
}

#[cfg(test)]
mod tests {

    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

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
    fn warns_only_where_saved_runners_use_the_host() {
        let dir = std::env::temp_dir().join(format!("rr-agent-warning-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("machine.json");
        for (os, arch) in [
            ("linux", "aarch64"),
            ("macos", "x86_64"),
            ("macos", "aarch64"),
        ] {
            assert_eq!(runner_warning(&file, os, arch, false), None);
        }
        std::fs::write(&file, "{}").unwrap();
        let host_warning = "Warning: This machine runs jobs on the host, so they can use the CLI's sign-in once Allow changes is on. Turn Allow changes off or disconnect in Settings › Agents.";
        for (os, arch) in [
            ("linux", "aarch64"),
            ("linux", "x86_64"),
            ("macos", "x86_64"),
        ] {
            assert_eq!(runner_warning(&file, os, arch, false), Some(host_warning));
        }
        assert_eq!(runner_warning(&file, "macos", "aarch64", false), None);
        assert_eq!(runner_warning(&file, "linux", "x86_64", true), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn session(expires_at: u64) -> Session {
        Session {
            server: "https://app.example".into(),
            client_id: "client".into(),
            access_token: "access".into(),
            refresh_token: "refresh".into(),
            expires_at,
        }
    }

    #[test]
    fn refreshes_shortly_before_expiry() {
        assert!(session(1_000).fresh(1_000 - EXPIRY_MARGIN_SECS - 1));
        assert!(!session(1_000).fresh(1_000 - EXPIRY_MARGIN_SECS));
        assert!(!session(1_000).fresh(2_000));
    }

    #[test]
    fn keeps_the_old_refresh_token_when_a_refresh_leaves_it_out() {
        let body = json!({ "access_token": "a2", "expires_in": 900 });
        let next = session_from("s", "c", &body, Some("r1"), 100).unwrap();
        assert_eq!(
            (next.refresh_token.as_str(), next.expires_at),
            ("r1", 1_000)
        );
        let rotated = json!({ "access_token": "a3", "refresh_token": "r2" });
        assert_eq!(
            session_from("s", "c", &rotated, Some("r1"), 0)
                .unwrap()
                .refresh_token,
            "r2"
        );
        assert!(session_from("s", "c", &json!({ "access_token": "a" }), None, 0).is_none());
        assert!(session_from("s", "c", &json!({ "refresh_token": "r" }), None, 0).is_none());
    }

    #[test]
    fn saves_privately_and_reads_back() {
        let dir = std::env::temp_dir().join(format!("rr-agent-{}", std::process::id()));
        let file = dir.join("agent.json");
        save_to(&file, &session(42)).unwrap();
        assert_eq!(read_from(&file), Some(session(42)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        std::fs::write(&file, "{\"server\":\"s\"}").unwrap();
        assert_eq!(read_from(&file), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn explains_oauth_failures() {
        let described = json!({ "error": "invalid_grant", "error_description": "Token revoked." });
        assert_eq!(describe_failure("s", 400, &described), "Token revoked");
        assert_eq!(
            describe_failure("s", 400, &json!({ "error": "invalid_grant" })),
            "invalid_grant"
        );
        assert_eq!(
            describe_failure("https://s", 502, &Value::Null),
            "https://s answered HTTP 502"
        );
    }

    /// Answers each request with the next canned response and records what was sent.
    fn serve(responses: Vec<(u16, Value)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in responses {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream);
                let mut head = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                    if line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                let mut payload = vec![0; length];
                reader.read_exact(&mut payload).unwrap();
                seen.push(format!("{head}\n{}", String::from_utf8_lossy(&payload)));
                let text = body.to_string();
                let mut stream = reader.into_inner();
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                )
                .unwrap();
            }
            seen
        });
        (url, handle)
    }

    #[test]
    fn posts_form_encoded_and_keeps_the_error_body() {
        let (url, server) = serve(vec![(400, json!({ "error": "authorization_pending" }))]);
        let answer = post_form(
            &url,
            "/api/auth/oauth2/token",
            &[("grant_type", DEVICE_GRANT), ("client_id", "a b")],
        );
        assert!(
            matches!(answer, Answer::Failed(400, ref body) if oauth_error(body) == Some("authorization_pending"))
        );
        let seen = server.join().unwrap();
        assert!(seen[0].starts_with("POST /api/auth/oauth2/token"));
        assert!(seen[0].contains("application/x-www-form-urlencoded"));
        assert!(seen[0].ends_with(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&client_id=a+b"
        ));
    }

    #[test]
    fn retries_once_with_a_refreshed_token_and_names_the_workspace() {
        let dir = std::env::temp_dir().join(format!("rr-agent-call-{}", std::process::id()));
        let file = dir.join("agent.json");
        let (url, server) = serve(vec![
            (401, Value::Null),
            (
                200,
                json!({ "access_token": "new", "refresh_token": "r2", "expires_in": 900 }),
            ),
            (200, json!({ "ok": true })),
        ]);
        let mut s = Session {
            server: url.clone(),
            ..session(now() + 3_600)
        };
        let reply = call_in(
            &file,
            &mut s,
            "GET",
            "/api/workspaces/w1/runner-order",
            Some("w1"),
            None,
        )
        .unwrap();
        assert!(matches!(reply, Reply::Ok(ref body) if body["ok"] == true));
        assert_eq!(
            (s.access_token.as_str(), s.refresh_token.as_str()),
            ("new", "r2")
        );
        assert_eq!(read_from(&file).map(|s| s.access_token), Some("new".into()));
        let seen = server.join().unwrap();
        assert!(
            seen[0]
                .to_ascii_lowercase()
                .contains("authorization: bearer access")
        );
        assert!(
            seen[0]
                .to_ascii_lowercase()
                .contains("x-relayrunner-workspace: w1")
        );
        assert!(
            seen[1].contains(
                "grant_type=refresh_token&refresh_token=refresh&client_id=client&resource="
            )
        );
        assert!(
            seen[2]
                .to_ascii_lowercase()
                .contains("authorization: bearer new")
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
