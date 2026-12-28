//! Runs the job a `run` message hands the machine: on this machine in a slot's copy of
//! actions/runner, or in a VM.

use crate::connection::{Report, Run};
use crate::events;
use crate::history;
use crate::isolated::{self, Isolation};
use crate::jit_config;
use crate::protocol::{JobState, JobUpdate, JobUsage};
use crate::usage::{self, Source};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

/// How long a runner gets to exit once GitHub says its job is over. It usually takes seconds.
const ENDED_GRACE: Duration = Duration::from_secs(60);
/// How long to wait for what should end at once: a killed runner, its output, its last sample.
const WIND_DOWN: Duration = Duration::from_secs(10);

/// What a job leaves in its slot.
pub const JOB_STATE: [&str; 4] = ["_work", ".runner", ".credentials", ".credentials_rsaparams"];
// Only what the runner needs, so the CLI's own secrets don't reach workflow steps.
#[cfg(unix)]
const RUNNER_ENV: &[&str] = &[
    "HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TMPDIR", "SHELL",
];
// Windows programs, the runner's .NET and PowerShell among them, need these to start.
#[cfg(windows)]
const RUNNER_ENV: &[&str] = &[
    "ALLUSERSPROFILE",
    "APPDATA",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "COMPUTERNAME",
    "ComSpec",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "Path",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "PSModulePath",
    "PUBLIC",
    "SystemDrive",
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERDOMAIN",
    "USERNAME",
    "USERPROFILE",
    "windir",
];

/// Where a job's runner runs.
#[derive(Clone, Debug)]
pub enum Launcher {
    /// A slot's runner directory, holding run.sh (run.cmd on Windows).
    Host(PathBuf),
    Vm(Arc<Isolation>),
}

/// The runner's own name for the job and GitHub's result for it, once it prints them.
type RunnerResult = Arc<Mutex<Option<(String, String)>>>;

/// Runs the job and reports each update. `prefix` goes in front of each line of its output.
pub async fn run(
    launcher: Launcher,
    run: Run,
    slot: u32,
    prefix: String,
    report: Report,
    slot_note: String,
) {
    let route_id = run.route_id.clone();
    let update = |state, message: Option<String>, usage: Option<JobUsage>| JobUpdate {
        route_id: route_id.clone(),
        state,
        message,
        usage,
    };
    let mut repo = None;
    // Nothing runs on a config that points the runner anywhere but GitHub.
    match jit_config::check(&run.jit_config, &route_id) {
        Err(reason) => {
            report(update(
                JobState::Failed,
                Some(format!("Refused the job's runner config: {reason}.")),
                None,
            ));
            return;
        }
        Ok(Some(name)) => {
            events::log(&format!("Job {route_id}{slot_note} is from {name}"));
            events::emit(&events::Event::JobRepo {
                route_id: route_id.to_string(),
                repo: name.to_string(),
            });
            repo = Some(name.to_string());
        }
        Ok(None) => {}
    }

    let mut command;
    let mut lease = None;
    match &launcher {
        Launcher::Host(dir) => {
            if !take_lock(&dir.join("job.lock")) {
                let message = format!("Another job is using the runner in {}.", dir.display());
                report(update(JobState::Failed, Some(message), None));
                return;
            }
            clean(dir).await;
            command = Command::new(dir.join(crate::install::RUN_SCRIPT));
            command
                .args(["--jitconfig", &run.jit_config])
                .current_dir(dir);
        }
        Launcher::Vm(isolation) => {
            let saves = run.job.as_ref().is_some_and(|j| j.saves_cache);
            lease = isolation
                .cache
                .as_ref()
                .zip(repo.as_deref())
                .and_then(|(cache, repo)| cache.lease(repo, saves));
            let args = isolated::run_args(&route_id, slot, isolation, lease.as_ref());
            isolation
                .debug
                .write(&format!("$ container {}", args.join(" ")));
            command = Command::new(isolated::container_command());
            command.args(&args);
        }
    }
    command
        .env_clear()
        .envs(
            RUNNER_ENV
                .iter()
                .filter_map(|k| std::env::var_os(k).map(|v| (k, v))),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Launcher::Vm(_) = &launcher {
        command.env("RUNNER_JIT_CONFIG", &run.jit_config);
    }

    let runner_result: RunnerResult = Arc::default();
    let mut started = None;
    let (result, clean_exit) = match command.spawn() {
        Err(e) => (
            update(
                JobState::Failed,
                Some(format!("Could not start the runner: {e}")),
                None,
            ),
            false,
        ),
        Ok(mut child) => {
            report(update(JobState::Started, None, None));
            started = Some((
                events::now_iso(),
                history::now_ms(),
                std::time::Instant::now(),
            ));
            let source = match &launcher {
                Launcher::Host(_) => match child.id() {
                    Some(pid) => Some(Source::Tree {
                        pid,
                        cpus: crate::sys::cpu_count(),
                        memory_mb: (crate::sys::total_memory().await as f64 / 1024.0 / 1024.0)
                            .round() as u64,
                    }),
                    None => None,
                },
                Launcher::Vm(i) => Some(Source::Vm {
                    name: isolated::container_name(&route_id),
                    cpus: i.cpus,
                    memory_mb: u64::from(i.memory_gb) * 1024,
                }),
            };
            let sampler = source.map(usage::sample);
            let out = child.stdout.take().map(|s| {
                let watch = Some((route_id.clone(), runner_result.clone()));
                forward(s, prefix.clone(), false, watch)
            });
            let err = child.stderr.take().map(|s| forward(s, prefix, true, None));
            let mut output: Vec<_> = [out, err].into_iter().flatten().collect();
            let status = wait(&mut child, &mut output, &run.ended, ENDED_GRACE).await;
            if status.is_none() {
                events::log(&format!(
                    "Job {route_id}{slot_note} is over on GitHub, but its runner didn't exit. Stopping it."
                ));
                stop(&mut child, &output).await;
            }
            let usage = match sampler {
                // A sample of a VM that hangs can hang too.
                Some((stop, task)) => {
                    let _ = stop.send(());
                    let last = tokio::time::timeout(WIND_DOWN, task).await;
                    last.ok().and_then(Result::ok).flatten()
                }
                None => None,
            };
            if let Launcher::Vm(i) = &launcher {
                i.debug.write(&format!(
                    "{}: exit {status:?}",
                    isolated::container_name(&route_id)
                ));
            }
            match status {
                None => (
                    update(
                        JobState::Failed,
                        Some(
                            "The runner didn't exit after its job ended, so it was stopped".into(),
                        ),
                        usage,
                    ),
                    false,
                ),
                Some(Ok(s)) if s.success() => (update(JobState::Finished, None, usage), true),
                Some(Ok(s)) => {
                    let message = match stop_signal(&s) {
                        Some(sig) => format!("The runner was stopped by {}", signal_name(sig)),
                        None => format!("The runner exited with {}", s.code().unwrap_or(-1)),
                    };
                    (update(JobState::Failed, Some(message), usage), false)
                }
                Some(Err(e)) => (update(JobState::Failed, Some(e.to_string()), usage), false),
            }
        }
    };

    match &launcher {
        Launcher::Host(dir) => {
            clean(dir).await;
            let _ = std::fs::remove_file(dir.join("job.lock"));
        }
        // `--rm` deletes the VM after a clean exit. Anything else may have left it behind.
        Launcher::Vm(i) if !clean_exit => isolated::cleanup(&route_id, i).await,
        Launcher::Vm(_) => {}
    }
    if let Some(lease) = lease {
        lease.finish();
    }
    if let Some((started_at, started_at_ms, clock)) = started {
        let entry = history::Entry::from(history::Finished {
            route_id: &route_id,
            repo,
            job: run.job.as_ref(),
            runner_result: runner_result.lock().unwrap().take(),
            state: result.state.clone(),
            message: result.message.clone(),
            slot,
            started_at,
            started_at_ms,
            duration_ms: clock.elapsed().as_millis() as u64,
            usage: result.usage.clone(),
        });
        history::append(&history::path(), &entry);
        events::emit(&events::Event::JobEnd(entry));
    }
    report(result);
}

/// Waits for the runner to exit and its output to end, which something a job left running can hold
/// open. None when it's still going `grace` after GitHub ended the job.
async fn wait(
    child: &mut Child,
    output: &mut [JoinHandle<()>],
    ended: &Notify,
    grace: Duration,
) -> Option<std::io::Result<ExitStatus>> {
    let exit = async {
        let status = child.wait().await;
        for task in output {
            let _ = task.await;
        }
        status
    };
    let overdue = async {
        ended.notified().await;
        tokio::time::sleep(grace).await;
    };
    tokio::select! {
        status = exit => Some(status),
        () = overdue => None,
    }
}

/// Kills the runner with everything it started, and stops reading its output. A VM's runner is only
/// the command attached to it: `isolated::cleanup` deletes the VM after.
async fn stop(child: &mut Child, output: &[JoinHandle<()>]) {
    // None once it exited, when only its output was still open.
    if let Some(pid) = child.id() {
        kill_tree(pid).await;
        let _ = child.start_kill();
        let _ = tokio::time::timeout(WIND_DOWN, child.wait()).await;
    }
    for task in output {
        task.abort();
    }
}

#[cfg(unix)]
async fn kill_tree(root: u32) {
    let processes = crate::sys::run("ps", &["-A", "-o", "pid=,ppid="]).await;
    for pid in crate::usage::tree(&processes.unwrap_or_default(), root) {
        // SAFETY: kill only sends a signal. `root` is our child and not reaped yet, so its pid
        // can't be another process's.
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
}

#[cfg(windows)]
async fn kill_tree(root: u32) {
    crate::sys::run("taskkill", &["/T", "/F", "/PID", &root.to_string()]).await;
}

#[cfg(unix)]
fn stop_signal(status: &std::process::ExitStatus) -> Option<i32> {
    std::os::unix::process::ExitStatusExt::signal(status)
}

/// Windows processes end with a code, never a signal.
#[cfg(not(unix))]
fn stop_signal(_: &std::process::ExitStatus) -> Option<i32> {
    None
}

#[cfg(unix)]
fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGINT => "SIGINT".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGHUP => "SIGHUP".into(),
        other => format!("signal {other}"),
    }
}

#[cfg(not(unix))]
fn signal_name(sig: i32) -> String {
    format!("signal {sig}")
}

/// The runner's output, line by line with `prefix`, to stderr when stdout carries events. On
/// stdout (`watch` set), the runner's line for how the job ended is kept for the history and
/// becomes a `job-result` event.
fn forward<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    stream: R,
    prefix: String,
    is_err: bool,
    watch: Option<(String, RunnerResult)>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some((route_id, kept)) = &watch
                && let Some((job, result)) = job_result(&line)
            {
                *kept.lock().unwrap() = Some((job.to_string(), result.to_string()));
                events::emit(&events::Event::JobResult {
                    route_id: route_id.to_string(),
                    job: job.to_string(),
                    result: result.to_string(),
                });
            }
            // Not println!, which panics when a write fails: on a full disk when the output goes
            // to a file, or once whatever read it has closed.
            let line = format!("{prefix}{line}\n");
            let _ = if is_err || events::on() {
                std::io::stderr().write_all(line.as_bytes())
            } else {
                std::io::stdout().write_all(line.as_bytes())
            };
        }
    })
}

/// The job's name and result from the runner's last line for it, such as
/// `2026-11-18 01:02:03Z: Job test completed with result: Failed`. The result is GitHub's:
/// Succeeded, Failed, Canceled and so on.
fn job_result(line: &str) -> Option<(&str, &str)> {
    let (head, result) = line.rsplit_once(" completed with result: ")?;
    let (_, job) = head.split_once(": Job ")?;
    Some((job, result.trim()))
}

/// Off the runtime's thread: `_work` can hold a whole checkout and its build output.
async fn clean(dir: &Path) {
    let dir = dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        for name in JOB_STATE {
            let path = dir.join(name);
            let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
        }
        crate::tidy::trim_runner_logs(&dir);
    })
    .await;
}

/// A symlink to our pid, the same lock older (TypeScript) versions take; on Windows, where a
/// symlink needs extra rights, a file holding it. A lock left by a process that has exited is
/// taken over.
pub fn take_lock(lock: &Path) -> bool {
    for _ in 0..2 {
        match create_lock(lock, &std::process::id().to_string()) {
            Ok(()) => return true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if lock_holder(lock).is_some() {
                    return false;
                }
                let _ = std::fs::remove_file(lock);
            }
            Err(_) => return false,
        }
    }
    false
}

#[cfg(unix)]
fn create_lock(lock: &Path, pid: &str) -> std::io::Result<()> {
    std::os::unix::fs::symlink(pid, lock)
}

#[cfg(not(unix))]
fn create_lock(lock: &Path, pid: &str) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(lock)?;
    file.write_all(pid.as_bytes())
}

#[cfg(unix)]
fn read_lock(lock: &Path) -> Option<String> {
    Some(std::fs::read_link(lock).ok()?.to_str()?.to_owned())
}

#[cfg(not(unix))]
fn read_lock(lock: &Path) -> Option<String> {
    std::fs::read_to_string(lock).ok()
}

/// The pid of the live process holding a lock, or None.
pub fn lock_holder(lock: &Path) -> Option<i32> {
    let pid: i32 = read_lock(lock)?.trim().parse().ok()?;
    (pid > 0 && process_alive(pid)).then_some(pid)
}

#[cfg(unix)]
fn process_alive(pid: i32) -> bool {
    // SAFETY: kill with signal 0 only checks the process exists.
    (unsafe { libc::kill(pid, 0) }) == 0
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
fn process_alive(pid: i32) -> bool {
    crate::win::process_alive(pid as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_runners_job_result() {
        assert_eq!(
            job_result("2026-11-18 01:02:03Z: Job test completed with result: Failed"),
            Some(("test", "Failed"))
        );
        assert_eq!(
            job_result(
                "2026-11-18 01:02:03Z: Job build (macos, 18) completed with result: Succeeded"
            ),
            Some(("build (macos, 18)", "Succeeded"))
        );
        assert_eq!(job_result("2026-11-18 01:02:03Z: Running job: test"), None);
        assert_eq!(job_result("Step completed with result: Failed"), None);
    }

    /// The Mac app sends stderr to a file, and a full disk fails every write to it. `/dev/full`
    /// does the same. The test runs itself again to get a stderr of its own.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn keeps_going_when_output_cant_be_written() {
        const CHILD: &str = "RELAYRUNNER_TEST_FULL_DISK";
        if std::env::var_os(CHILD).is_some() {
            let out: &[u8] = b"one\n2026-11-18 01:02:03Z: Job test completed with result: Failed\n";
            let kept = RunnerResult::default();
            let watch = Some(("r1".to_string(), kept.clone()));
            for (is_err, watch) in [(true, None), (false, watch)] {
                forward(out, String::new(), is_err, watch).await.unwrap();
            }
            assert!(kept.lock().unwrap().is_some());
            return;
        }
        let full = || {
            std::fs::File::options()
                .write(true)
                .open("/dev/full")
                .unwrap()
        };
        let name = "job::tests::keeps_going_when_output_cant_be_written";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--nocapture"])
            .env(CHILD, "1")
            .stdout(Stdio::null())
            .stderr(full())
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[cfg(unix)]
    fn runner(script: &str) -> (Child, Vec<JoinHandle<()>>) {
        let mut child = Command::new("sh")
            .args(["-c", script])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let out = forward(child.stdout.take().unwrap(), String::new(), false, None);
        (child, vec![out])
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stops_a_runner_that_outlives_its_job() {
        let pid_file = std::env::temp_dir().join(format!("rr-hung-{}", fastrand::u32(..)));
        let script = format!("sleep 600 & echo $! > {}; wait", pid_file.display());
        let (mut child, mut output) = runner(&script);
        let ended = Notify::new();
        ended.notify_one();
        let grace = Duration::from_millis(300);
        assert!(wait(&mut child, &mut output, &ended, grace).await.is_none());
        stop(&mut child, &output).await;
        assert!(child.try_wait().unwrap().is_some());
        // What it started is gone too. A killed process whose parent died waits for init to reap it.
        let started = std::fs::read_to_string(&pid_file).unwrap();
        let state = crate::sys::run("ps", &["-o", "stat=", "-p", started.trim()]).await;
        assert!(state.is_none_or(|s| s.starts_with('Z')));
        std::fs::remove_file(&pid_file).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gives_up_on_output_a_job_left_open() {
        // The runner exits, and what it left behind keeps its output open.
        let (mut child, mut output) = runner("sleep 5 & exit 0");
        let ended = Notify::new();
        ended.notify_one();
        let grace = Duration::from_millis(300);
        assert!(wait(&mut child, &mut output, &ended, grace).await.is_none());
        stop(&mut child, &output).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn leaves_a_runner_that_exits_in_time_alone() {
        let (mut child, mut output) = runner("sleep 0.2; exit 3");
        let ended = Notify::new();
        ended.notify_one();
        let status = wait(&mut child, &mut output, &ended, Duration::from_secs(30)).await;
        assert_eq!(status.unwrap().unwrap().code(), Some(3));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_runner_whose_job_goes_on_is_never_stopped() {
        let (mut child, mut output) = runner("sleep 0.5");
        let status = wait(&mut child, &mut output, &Notify::new(), Duration::ZERO).await;
        assert!(status.unwrap().unwrap().success());
    }

    #[test]
    fn locks_and_takes_over_stale_locks() {
        let dir = std::env::temp_dir().join(format!("rr-lock-{}", fastrand::u32(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let lock = dir.join("job.lock");
        assert!(take_lock(&lock));
        assert_eq!(lock_holder(&lock), Some(std::process::id() as i32));
        assert!(!take_lock(&lock));
        std::fs::remove_file(&lock).unwrap();
        create_lock(&lock, "999999999").unwrap();
        assert!(take_lock(&lock));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
