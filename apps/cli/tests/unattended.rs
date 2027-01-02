//! Signing in with no terminal, as in a service: `connect` stops before it asks for a code, while
//! `login` and `connect --events`, whose callers show the code themselves, still ask.

use std::net::TcpListener;
use std::process::{Command, Stdio};

/// Runs the command signed out with no terminal. Returns what it printed and whether it reached
/// the gateway, which hangs up on it.
fn run(case: &str, args: &[&str]) -> (String, bool) {
    let home = std::env::temp_dir().join(format!("rr-unattended-{case}-{}", std::process::id()));
    let gateway = TcpListener::bind("127.0.0.1:0").unwrap();
    gateway.set_nonblocking(true).unwrap();
    let url = format!("http://{}", gateway.local_addr().unwrap());
    let mut child = Command::new(env!("CARGO_BIN_EXE_relayrunner"))
        .args(args)
        .env("HOME", &home)
        .env("RELAYRUNNER_HOME", &home)
        .env("RELAYRUNNER_URL", url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut asked = false;
    while child.try_wait().unwrap().is_none() {
        asked |= gateway.accept().is_ok();
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    asked |= gateway.accept().is_ok();
    let out = child.wait_with_output().unwrap();
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(out.status.code(), Some(1));
    let text = [out.stdout, out.stderr].concat();
    (String::from_utf8_lossy(&text).into_owned(), asked)
}

#[test]
fn connect_stops_without_asking_for_a_code() {
    let (text, asked) = run("connect", &["connect", "--no-isolated"]);
    assert!(text.contains("Run `relayrunner login`"), "{text}");
    assert!(!asked, "{text}");
}

#[test]
fn login_still_asks_for_a_code() {
    let (text, asked) = run("login", &["login"]);
    assert!(asked, "{text}");
}

#[test]
fn connect_with_events_still_asks_for_a_code() {
    let (text, asked) = run("events", &["connect", "--events", "--no-isolated"]);
    assert!(asked, "{text}");
}
