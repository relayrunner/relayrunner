//! Isolated jobs: each job runs from GitHub's runner image in a Linux VM of its own, with Apple's
//! `container` tool on a Mac, or in a sandbox through Docker on Linux (linux.rs). The only part of
//! the machine a job sees is its repo's tool cache (cache.rs).

pub mod cache;
pub mod linux;

use crate::connection::Signals;
use crate::error::Error;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

const RUNNER_IMAGE: &str = "ghcr.io/actions/actions-runner";
const RELEASES: &str = "https://github.com/apple/container/releases";
pub const START_SCRIPT: &str = include_str!("start.sh");
const START_PATH: &str = "/usr/local/bin/relayrunner-start";
/// Where a job's repo cache is mounted in its VM. The start script points the tools at it.
const CACHE_MOUNT: &str = "/relayrunner/shared";
/// Where a job's Docker disk shows up in its VM.
const DOCKER_DISK: &str = "/relayrunner/docker.img";
const GH_KEYRING: &str = "/usr/share/keyrings/githubcli-archive-keyring.gpg";
const TOOLS: &str = "build-essential pkg-config cmake python3-pip python3-venv python-is-python3 zip xz-utils zstd bzip2 wget rsync file gettext-base bc time git-lfs sqlite3 docker-compose-v2 netcat-openbsd iputils-ping dnsutils iproute2 libssl-dev gh";
const NO_DNS: i32 = 3;
/// How long a job waits to hear whether its image is there, and for the image to be built.
const INSPECT_LIMIT: Duration = Duration::from_secs(30);
const BUILD_LIMIT: Duration = Duration::from_secs(10 * 60);
/// What `relayrunner firewall on` installs.
pub const RULES_FILE: &str = "/etc/pf.anchors/app.relayrunner";
pub const DAEMON_FILE: &str = "/Library/LaunchDaemons/app.relayrunner.firewall.plist";
/// The images `prepare` got, under ~/.relayrunner.
const IMAGES_FILE: &str = "isolated-images.json";
/// Left by a "no" to `offer_setup`, under ~/.relayrunner.
const DECLINED_FILE: &str = "isolation-declined";
/// Each slot's VMs get a network of their own, and Apple's tool keeps networks apart, so a job
/// can't reach another job running at the same time. Slot n gets 192.168.(64 + n).0/24 and
/// fd72:656c:6179:n::/64, so every job network sits in `JOB_NETWORKS` and `JOB_NETWORKS_V6`, and
/// Apple's default network (192.168.64.0/24) in the first.
const NETWORK_PREFIX: &str = "relayrunner-slot-";
pub const JOB_NETWORKS: &str = "192.168.64.0/18";
pub const JOB_NETWORKS_V6: &str = "fd72:656c:6179::/48";
pub const MOST_NETWORKS: u32 = 63;

#[derive(Debug, Clone)]
pub struct Isolation {
    /// On Linux, the sandbox Docker runs jobs in. None on a Mac.
    pub sandbox: Option<linux::Sandbox>,
    /// In a sandbox, the name servers each job asks directly (linux::host_dns).
    pub dns: Vec<String>,
    pub base: String,
    pub image: String,
    pub local_network: bool,
    pub debug: DebugLog,
    pub runner_version: String,
    pub cpus: u32,
    pub memory_gb: u32,
    /// Each slot's network, from slot 1. None shares Apple's default network.
    pub networks: Vec<Option<String>>,
    /// The tool caches jobs keep between runs, or None when they're off (`--no-cache`).
    pub cache: Option<Arc<cache::Cache>>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    Ready,
    Stopped,
    Missing,
    Unsupported,
    /// Linux: Docker runs, but this user can't reach it.
    NoAccess,
    /// Linux: Docker works, with no sandbox runtime for jobs.
    NoSandbox,
}

/// What each job runs in, for what `connect` says.
pub fn noun(isolation: &Isolation) -> &'static str {
    isolation
        .sandbox
        .as_ref()
        .map_or("Linux VM", linux::Sandbox::noun)
}

/// This machine, as `connect` names it.
pub fn this_machine() -> &'static str {
    if cfg!(target_os = "macos") {
        "this Mac"
    } else {
        "this machine"
    }
}

/// Why jobs can't run isolated here, or None. Apple's tool needs Apple silicon and macOS 26
/// (Darwin 25). On Linux, whether Docker and a sandbox are set up is the state's business.
pub async fn unsupported_reason() -> Option<&'static str> {
    if cfg!(target_os = "linux") {
        return None;
    }
    if !cfg!(target_os = "macos") {
        return Some("Running jobs in VMs needs a Mac with Apple silicon and macOS 26 or later.");
    }
    if !cfg!(target_arch = "aarch64") {
        return Some(
            "Running jobs in VMs needs a Mac with Apple silicon. This one has an Intel chip.",
        );
    }
    let darwin = crate::sys::run("uname", &["-r"]).await.unwrap_or_default();
    let major: u32 = darwin
        .split('.')
        .next()
        .and_then(|m| m.parse().ok())
        .unwrap_or(0);
    (major < 25)
        .then_some("Running jobs in VMs needs macOS 26 or later. Update macOS, then try again.")
}

pub async fn state() -> State {
    if cfg!(target_os = "linux") {
        return linux::detect().await.state();
    }
    if unsupported_reason().await.is_some() {
        return State::Unsupported;
    }
    match call(&["system", "status"], None, true).await.0 {
        None => State::Missing,
        Some(0) => State::Ready,
        Some(_) => State::Stopped,
    }
}

/// Starts Apple's container tool without asking on a Mac that has run jobs in VMs before. It's
/// stopped after a restart, and the Mac app has no terminal to ask in.
pub async fn start_again() {
    let home = crate::credentials::home();
    if !cfg!(target_os = "macos")
        || crate::ui::can_ask()
        || !should_start_again(&home, state().await)
    {
        return;
    }
    crate::events::log("Starting Apple's container tool, so jobs run in VMs…");
    let (code, output) = call(&["system", "start"], None, false).await;
    if code != Some(0) {
        crate::ui::warn(&format!(
            "Could not start Apple's container tool: {}",
            output.trim()
        ));
    }
}

fn should_start_again(home: &Path, state: State) -> bool {
    state == State::Stopped && home.join(IMAGES_FILE).exists() && !home.join(DECLINED_FILE).exists()
}

/// When `connect` finds isolation not set up and someone is at the terminal, offers to set it up
/// there and then. A "no" is remembered, so later runs only warn; `relayrunner sandbox setup` on
/// Linux, or starting Apple's container tool on a Mac, still sets it up any time.
pub async fn offer_setup(state: State) -> State {
    let declined = crate::credentials::home().join(DECLINED_FILE);
    let linux = cfg!(target_os = "linux");
    if !crate::ui::can_ask() || declined.exists() || unsupported_reason().await.is_some() {
        return state;
    }
    let question = match state {
        State::NoSandbox => {
            "Run each job in a sandbox, away from your files? This installs gVisor and needs your password."
        }
        State::Stopped if !linux => {
            "Start Apple's container tool, so each job runs in a VM of its own, away from your files?"
        }
        State::Missing if !linux => {
            "Each job can run in a VM of its own, away from your files, with Apple's container tool. Open its download page?"
        }
        _ => return state,
    };
    match crate::ui::confirm(question, true) {
        Some(true) => {}
        Some(false) => {
            let _ = std::fs::create_dir_all(crate::credentials::home());
            let _ = std::fs::write(&declined, "");
            return state;
        }
        None => return state,
    }
    match state {
        State::NoSandbox => {
            if let Err(e) = linux::command(Some("setup")).await {
                crate::ui::warn(&e.message);
            }
        }
        State::Stopped => {
            let _ = std::process::Command::new("container")
                .args(["system", "start"])
                .status();
        }
        _ => {
            let _ = std::process::Command::new("open").arg(RELEASES).status();
            crate::ui::info("Install it, then run `relayrunner connect` again.");
            return state;
        }
    }
    self::state().await
}

/// What `connect` says when jobs run on the machine itself because isolation isn't set up. Every
/// state but Ready gets one, so jobs never run on the host without a warning.
pub fn setup_hint(state: State, reason: Option<&str>) -> Option<String> {
    if cfg!(target_os = "linux") {
        return linux::setup_hint(state);
    }
    let step = match state {
        State::Missing => format!(
            "install Apple's container tool from {RELEASES} and run `container system start`"
        ),
        State::Stopped => "run `container system start`".into(),
        State::Ready => return None,
        _ => {
            return Some(format!(
                "Jobs run on this Mac itself, where they can read your files. Only take jobs from repos you trust.{}",
                reason.map(|r| format!(" {r}")).unwrap_or_default()
            ));
        }
    };
    Some(format!(
        "Jobs run on this Mac itself, where they can read your files. To run each job in its own Linux VM, {step}."
    ))
}

pub fn firewall_installed() -> bool {
    if cfg!(target_os = "linux") {
        return linux::firewall_installed();
    }
    [RULES_FILE, DAEMON_FILE]
        .iter()
        .all(|f| Path::new(f).exists())
}

/// How big `isolated.log` gets before it's rotated.
const LOG_BYTES: u64 = 5 << 20;

/// A file recording what the VMs did, to share when something goes wrong. Never a job's output or
/// its JIT config. The home folder becomes `~`.
#[derive(Debug, Clone)]
pub struct DebugLog {
    pub path: PathBuf,
}

impl DebugLog {
    pub fn start(home: &Path) -> DebugLog {
        let log = DebugLog {
            path: home.join("isolated.log"),
        };
        // The last run's is kept, for when it's why someone started this one.
        crate::tidy::rotate(&log.path, 0);
        log.write(&format!(
            "relayrunner {} (rust), {} {}",
            crate::VERSION,
            std::env::consts::OS,
            std::env::consts::ARCH
        ));
        log
    }

    /// Keeps the last LOG_BYTES or so, in this file and `isolated.1.log`.
    pub fn write(&self, text: &str) {
        // One job at a time, so two can't both rotate it.
        static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _writing = WRITING.lock();
        crate::tidy::rotate(&self.path, LOG_BYTES);
        let home = std::env::var("HOME").unwrap_or_default();
        let mut text = text.trim_end().to_string();
        if !home.is_empty() {
            text = text.replace(&home, "~");
        }
        let line = format!("{} {text}\n", crate::events::now_iso());
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        if let Ok(mut file) = options.open(&self.path) {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

pub fn dockerfile(base: &str, tools: bool) -> String {
    let install = format!(
        r#"RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o {GH_KEYRING} \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by={GH_KEYRING}] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends {TOOLS} \
  && apt-get clean && rm -rf /var/lib/apt/lists/*
RUN node=$(ls -d /home/runner/externals/node[0-9]* 2>/dev/null | grep -v _alpine | sort -V | tail -n 1) \
  && {{ [ -z "$node" ] || {{ ln -sf "$node"/bin/* /usr/local/bin/ \
    && echo prefix=/usr/local > "$node"/lib/node_modules/npm/npmrc \
    && mkdir -p /usr/local/lib/node_modules \
    && chown runner /usr/local/bin /usr/local/lib/node_modules; }}; }}
"#
    );
    format!(
        "FROM {base}\nUSER root\nRUN apt-get update && apt-get install -y --no-install-recommends iptables nftables e2fsprogs && apt-get clean\n{}COPY --chmod=755 start.sh {START_PATH}\n",
        if tools { install.as_str() } else { "" }
    )
}

/// The job image's tag, which changes with the base image, the Dockerfile or the start script.
pub fn job_image(base: &str, tools: bool) -> String {
    let mut hash = Sha256::new();
    hash.update(dockerfile(base, tools));
    hash.update(START_SCRIPT);
    let hex = format!("{:x}", hash.finalize());
    format!("relayrunner-runner:{}", &hex[..12])
}

/// Each VM's size as asked for with --cpus and --memory.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Wanted {
    pub cpus: Option<u32>,
    pub memory_gb: Option<u32>,
}

pub fn parse_size(
    cpus: Option<&str>,
    memory: Option<&str>,
    cores: u32,
    memory_bytes: u64,
) -> Result<Wanted, Error> {
    let whole =
        |flag: &str, value: Option<&str>, most: u64, unit: &str| -> Result<Option<u32>, Error> {
            let Some(value) = value.filter(|v| !v.is_empty()) else {
                return Ok(None);
            };
            let n: u64 = value
                .trim()
                .parse()
                .ok()
                .filter(|n| *n >= 1)
                .ok_or_else(|| {
                    Error::new(
                        "USAGE",
                        format!("{flag} takes a whole number, not \"{value}\"."),
                    )
                })?;
            if n > most {
                return Err(Error::new(
                    "USAGE",
                    format!("{flag} {n} is more than this machine's {most} {unit}."),
                ));
            }
            Ok(Some(n as u32))
        };
    Ok(Wanted {
        cpus: whole("--cpus", cpus, u64::from(cores), "CPU cores")?,
        memory_gb: whole("--memory", memory, memory_bytes / cache::GB, "GB of memory")?,
    })
}

/// How many jobs of that size fit when --concurrency doesn't say: in the cores and half the memory.
pub fn slots_for(size: Wanted, cores: u32, memory_bytes: u64) -> Option<u32> {
    if size.cpus.is_none() && size.memory_gb.is_none() {
        return None;
    }
    let gb = memory_bytes as f64 / f64::from(1u32 << 30);
    let by_cpu = size.cpus.map_or(u32::MAX, |c| cores / c);
    let by_memory = size
        .memory_gb
        .map_or(u32::MAX, |m| (gb / 2.0 / f64::from(m)).floor() as u32);
    Some(by_cpu.min(by_memory).max(1))
}

pub fn check_fits(size: Wanted, slots: u32, memory_bytes: u64) -> Result<(), Error> {
    let gb = memory_bytes / cache::GB;
    match size.memory_gb {
        Some(m) if u64::from(m) * u64::from(slots) > gb => Err(Error::new(
            "USAGE",
            format!(
                "{slots} jobs with {m} GB each is more than this machine's {gb} GB of memory. Lower --concurrency or --memory."
            ),
        )),
        _ => Ok(()),
    }
}

/// Each VM's share: an even split of the cores, and of half the memory (2 to 16 GB), unless given.
pub fn vm_size(slots: u32, wanted: Wanted, cores: u32, memory_bytes: u64) -> (u32, u32) {
    let gb = memory_bytes as f64 / f64::from(1u32 << 30);
    (
        wanted.cpus.unwrap_or_else(|| (cores / slots).max(2)),
        wanted
            .memory_gb
            .unwrap_or_else(|| ((gb / 2.0 / f64::from(slots)).floor() as u32).clamp(2, 16)),
    )
}

pub fn dns_message(base: &str) -> String {
    format!(
        "Linux VMs on this Mac can't look up hostnames, though the Mac itself can.\nVPN or DNS filtering software often causes this, even when it's disconnected or its app is closed. Quit it fully, then run `relayrunner connect` again.\n\nTo check, this should print an address:\n  container run --rm {base} getent ahostsv4 github.com\n\nTo run jobs on the Mac without VMs for now, use `relayrunner connect --no-isolated`."
    )
}

pub struct Prepare<'a> {
    pub slots: u32,
    pub image: Option<String>,
    pub local_network: bool,
    pub size: Wanted,
    pub log: &'a (dyn Fn(&str) + Sync),
    pub debug: DebugLog,
    pub home: PathBuf,
    pub runner_version: String,
    /// Images jobs may still be running from, kept until the next update.
    pub keep: Vec<String>,
    pub cache: Option<Arc<cache::Cache>>,
}

fn failure(code: &'static str, message: String, debug: &DebugLog) -> Error {
    Error::new(
        code,
        format!("{message} Details are in {}.", debug.path.display()),
    )
}

async fn has_image(image: &str, debug: Option<&DebugLog>) -> bool {
    call(&["image", "inspect", image], debug, true).await.0 == Some(0)
}

/// A build's folder, deleted even when the build is cut short.
struct Context(PathBuf);

impl Drop for Context {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Builds the job image unless it's there. One build at a time: on a Mac, each ends by deleting
/// the builder VM they share.
async fn build_image(
    base: &str,
    image: &str,
    docker: bool,
    log_file: &DebugLog,
    log: &(dyn Fn(&str) + Sync),
) -> Result<(), Error> {
    static BUILDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _building = BUILDING.lock().await;
    let debug = Some(log_file);
    if tokio::time::timeout(INSPECT_LIMIT, has_image(image, debug)).await == Ok(true) {
        return Ok(());
    }
    let tools = image == job_image(base, true);
    log(&format!(
        "Building the job image from {base}. This happens once per runner version…"
    ));
    let context = Context(std::env::temp_dir().join(format!(
        "relayrunner-image-{}-{}",
        std::process::id(),
        fastrand::u32(..)
    )));
    let written = std::fs::create_dir_all(&context.0)
        .and_then(|()| std::fs::write(context.0.join("Dockerfile"), dockerfile(base, tools)))
        .and_then(|()| std::fs::write(context.0.join("start.sh"), START_SCRIPT));
    let build = match written {
        Ok(()) => {
            let folder = context.0.to_string_lossy();
            call(
                &["build", "--progress", "plain", "--tag", image, &folder],
                debug,
                false,
            )
            .await
        }
        Err(e) => (None, e.to_string()),
    };
    drop(context);
    // The build leaves Apple's builder VM behind; it comes back by itself when needed.
    if !docker {
        for action in ["stop", "delete"] {
            let args = ["builder", action];
            let _ = tokio::time::timeout(DELETE_LIMIT, call(&args, debug, false)).await;
        }
    }
    if build.0 == Some(0) {
        return Ok(());
    }
    let dns = [
        "Temporary failure resolving",
        "Could not resolve host",
        "Name or service not known",
    ];
    if !docker && dns.iter().any(|d| build.1.contains(d)) {
        return Err(failure("ISOLATED_DNS", dns_message(base), log_file));
    }
    Err(failure(
        "ISOLATED_IMAGE",
        format!("Could not build the job image from {base}."),
        log_file,
    ))
}

/// Builds the job image again when something deleted it since `prepare`, such as a scheduled
/// `docker image prune -a`. Gives up once GitHub ended the job, or this
/// machine was removed.
pub async fn ensure_image(isolation: &Isolation, signals: &Signals) -> Result<(), Error> {
    let debug = &isolation.debug;
    let ready = async {
        let there = has_image(&isolation.image, Some(debug));
        // No answer: the job tries to start anyway.
        if tokio::time::timeout(INSPECT_LIMIT, there).await != Ok(false) {
            return Ok(());
        }
        let build = build_image(
            &isolation.base,
            &isolation.image,
            isolation.sandbox.is_some(),
            debug,
            &|line: &str| crate::events::log(line),
        );
        let late = |_| {
            Err(Error::new(
                "ISOLATED_IMAGE",
                "Building the job image took over 10 minutes.",
            ))
        };
        tokio::time::timeout(BUILD_LIMIT, build)
            .await
            .unwrap_or_else(late)
    };
    let over = async {
        tokio::select! {
            () = signals.ended.notified() => {}
            () = signals.stop.notified() => {}
        }
    };
    tokio::select! {
        result = ready => result,
        () = over => Err(Error::new(
            "ISOLATED_IMAGE",
            "The job ended before its image was ready.",
        )),
    }
}

/// Checks Apple's container tool runs and gets the job image ready, so the first job doesn't wait.
pub async fn prepare(options: Prepare<'_>) -> Result<Isolation, Error> {
    let debug = Some(&options.debug);
    let fail = |code, message| failure(code, message, &options.debug);
    let sandbox = if cfg!(target_os = "linux") {
        call(&["--version"], debug, false).await;
        match linux::detect().await {
            linux::Docker::Ready(sandbox) => Some(sandbox),
            other => {
                let hint = linux::setup_hint(other.state()).unwrap_or_default();
                return Err(Error::new(
                    "ISOLATED_SETUP",
                    hint.replace(
                        "Jobs run on this machine itself, where they can read your files. To run each job in a sandbox of its own, ",
                        "To run each job in a sandbox, ",
                    ),
                ));
            }
        }
    } else {
        None
    };
    let (status, _) = if sandbox.is_some() {
        (Some(0), String::new())
    } else {
        call(&["system", "status"], debug, false).await
    };
    if sandbox.is_none() {
        call(&["--version"], debug, false).await;
    }
    match status {
        None => {
            return Err(Error::new(
                "ISOLATED_SETUP",
                format!(
                    "Running jobs in VMs needs Apple's container tool. Install it from {RELEASES}, then run `container system start`."
                ),
            ));
        }
        Some(0) => {}
        Some(_) => return Err(fail(
            "ISOLATED_SETUP",
            "Apple's container tool isn't running. Run `container system start`, then try again."
                .into(),
        )),
    }

    let base = options
        .image
        .clone()
        .unwrap_or_else(|| format!("{RUNNER_IMAGE}:{}", options.runner_version));
    let mut mine = Vec::new();
    if !has_image(&base, debug).await {
        (options.log)(&format!(
            "Downloading {base}. This happens once per runner version…"
        ));
        if call(&["image", "pull", &base], debug, false).await.0 != Some(0) {
            return Err(fail(
                "ISOLATED_IMAGE",
                format!("Could not download {base}."),
            ));
        }
        if options.image.is_none() {
            mine.push(base.clone());
        }
    }
    let dns_check = format!(
        "for try in 1 2 3 4 5; do\n  RES_OPTIONS=\"timeout:1 attempts:1\" getent ahostsv4 github.com >/dev/null && exit 0\ndone\nexit {NO_DNS}"
    );
    let mut check = vec!["run", "--rm"];
    if let Some(sandbox) = &sandbox {
        check.extend(["--runtime", sandbox.runtime()]);
    }
    check.extend([base.as_str(), "sh", "-c", &dns_check]);
    if call(&check, debug, false).await.0 == Some(NO_DNS) {
        let message = if sandbox.is_some() {
            format!(
                "Sandboxed containers on this machine can't look up hostnames, though the machine itself can. Check Docker's DNS settings, then run `relayrunner connect` again.\n\nTo check, this should print an address:\n  docker run --rm --runtime {} {base} getent ahostsv4 github.com",
                sandbox.as_ref().map_or("", linux::Sandbox::runtime)
            )
        } else {
            dns_message(&base)
        };
        return Err(fail("ISOLATED_DNS", message));
    }
    let image = job_image(&base, options.image.is_none());
    mine.push(image.clone());
    build_image(
        &base,
        &image,
        sandbox.is_some(),
        &options.debug,
        options.log,
    )
    .await?;
    let mut in_use = vec![base.clone(), image.clone()];
    in_use.extend(options.keep.iter().cloned());
    prune(
        &options.home.join(IMAGES_FILE),
        &in_use,
        &mine,
        debug,
        options.log,
    )
    .await;
    // Jobs run in VMs now, so an earlier "no" to them is out of date.
    let _ = std::fs::remove_file(options.home.join(DECLINED_FILE));
    let networks = slot_networks(options.slots, sandbox.is_some(), debug, options.log).await;
    let cores = crate::sys::cpu_count();
    let (cpus, memory_gb) = vm_size(
        options.slots,
        options.size,
        cores,
        crate::sys::total_memory().await,
    );
    Ok(Isolation {
        dns: if sandbox.is_some() {
            linux::host_dns()
        } else {
            Vec::new()
        },
        sandbox,
        base,
        image,
        local_network: options.local_network,
        debug: options.debug.clone(),
        runner_version: options.runner_version.clone(),
        cpus,
        memory_gb,
        networks,
        cache: options.cache,
    })
}

/// Deletes job VMs that have stopped but are still there, disk and all, which a `connect` or a
/// computer that crashed can leave. Without --force, one that's still running a job stays. Call it
/// before going online, since one just made for a job hasn't started yet either. It returns once it
/// knows which to delete, and deletes them in the background.
pub async fn remove_stopped(isolation: &Isolation) {
    let docker = isolation.sandbox.is_some();
    let (list, delete): (&[&str], _) = if docker {
        (&["ps", "--all", "--format", "{{.Names}}"], "rm")
    } else {
        (&["list", "--all", "--quiet"], "delete")
    };
    let listed = tokio::time::timeout(DELETE_LIMIT, call(list, None, false)).await;
    let Ok((Some(0), listed)) = listed else {
        return;
    };
    let names: Vec<String> = listed
        .lines()
        .map(str::trim)
        .filter(|n| is_job_vm(n))
        .map(str::to_owned)
        .collect();
    let debug = isolation.debug.clone();
    tokio::spawn(async move {
        for name in names {
            let args = [delete, name.as_str()];
            let _ = tokio::time::timeout(DELETE_LIMIT, call(&args, Some(&debug), false)).await;
        }
    });
}

/// Whether `container_name` made this name, from a route id.
fn is_job_vm(name: &str) -> bool {
    name.strip_prefix("relayrunner-")
        .is_some_and(|id| id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn network_name(slot: u32) -> String {
    format!("{NETWORK_PREFIX}{slot}")
}

fn network_subnet(slot: u32) -> String {
    format!("192.168.{}.0/24", 64 + slot)
}

fn network_subnet_v6(slot: u32) -> String {
    format!("fd72:656c:6179:{slot:x}::/64")
}

/// Makes each slot's network, or keeps the one an earlier run made, and deletes ones for slots
/// this run doesn't have. A slot whose network can't be made shares Apple's default network,
/// as every job did before.
async fn slot_networks(
    slots: u32,
    docker: bool,
    debug: Option<&DebugLog>,
    log: &(dyn Fn(&str) + Sync),
) -> Vec<Option<String>> {
    let list: &[&str] = if docker {
        &["network", "ls", "--format", "{{.Name}}"]
    } else {
        &["network", "list", "--quiet"]
    };
    let (_, listed) = call(list, debug, false).await;
    let listed: Vec<&str> = listed.lines().map(str::trim).collect();
    for name in &listed {
        let extra = name
            .strip_prefix(NETWORK_PREFIX)
            .and_then(|n| n.parse::<u32>().ok())
            .is_some_and(|n| n > slots.min(MOST_NETWORKS));
        if extra {
            let delete = if docker { "rm" } else { "delete" };
            call(&["network", delete, name], debug, false).await;
        }
    }
    let mut networks = Vec::new();
    for slot in 1..=slots {
        let name = network_name(slot);
        let made = slot <= MOST_NETWORKS
            && (listed.contains(&name.as_str()) || create_network(slot, docker, debug).await);
        networks.push(made.then_some(name));
    }
    let shared: Vec<String> = (1..=slots)
        .zip(&networks)
        .filter(|(_, n)| n.is_none())
        .map(|(slot, _)| slot.to_string())
        .collect();
    if !shared.is_empty() {
        log(&format!(
            "Couldn't give slot {} a network of its own, so jobs there share one with other jobs on {}.",
            shared.join(", "),
            this_machine()
        ));
    }
    networks
}

/// On Linux, Docker picks each network's addresses from its own pools, which it keeps clear of
/// the machine's networks. Docker keeps its bridge networks apart, as Apple's tool does.
async fn create_network(slot: u32, docker: bool, debug: Option<&DebugLog>) -> bool {
    if docker {
        // The bridge's name is how the firewall `relayrunner sandbox setup` installs finds it.
        let name = network_name(slot);
        let bridge = format!(
            "com.docker.network.bridge.name={}{slot}",
            linux::BRIDGE_PREFIX
        );
        let args = [
            "network",
            "create",
            "--label",
            "app.relayrunner=1",
            "--opt",
            &bridge,
            &name,
        ];
        return call(&args, debug, false).await.0 == Some(0);
    }
    let args = [
        "network",
        "create",
        "--label",
        "app.relayrunner=1",
        "--subnet",
        &network_subnet(slot),
        "--subnet-v6",
        &network_subnet_v6(slot),
        &network_name(slot),
    ];
    call(&args, debug, false).await.0 == Some(0)
}

/// Deletes images earlier runs downloaded or built that this one doesn't use. Images the user got
/// themselves are never in the record.
async fn prune(
    file: &Path,
    in_use: &[String],
    mine: &[String],
    debug: Option<&DebugLog>,
    log: &(dyn Fn(&str) + Sync),
) {
    let delete = if cfg!(target_os = "linux") {
        "rm"
    } else {
        "delete"
    };
    let recorded: Vec<String> = std::fs::read_to_string(file)
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<serde_json::Value>>(&t).ok())
        .map(|list| {
            list.into_iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    for image in &recorded {
        if !in_use.contains(image)
            && call(&["image", delete, image], debug, false).await.0 == Some(0)
        {
            log(&format!("Removed the old image {image}."));
        }
    }
    let keep: Vec<&String> = in_use
        .iter()
        .filter(|i| recorded.contains(i) || mine.contains(i))
        .collect();
    if let Ok(text) = serde_json::to_string_pretty(&keep) {
        let _ = std::fs::write(file, format!("{text}\n"));
    }
}

/// The VM's name, which is also how a running job is found and deleted.
pub fn container_name(route_id: &str) -> String {
    let mut name = String::from("relayrunner-");
    let mut dash = false;
    for c in route_id.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            name.push(c);
            dash = false;
        } else if !dash {
            name.push('-');
            dash = true;
        }
    }
    name
}

/// `container run` arguments for one job in a slot (from 1). The JIT config travels in the
/// environment, so it never shows in the process list.
pub fn run_args(
    route_id: &str,
    slot: u32,
    isolation: &Isolation,
    cache: Option<&cache::Lease>,
) -> Vec<String> {
    let mut args: Vec<String> = [
        "run",
        "--rm",
        "--name",
        &container_name(route_id),
        "--cpus",
        &isolation.cpus.to_string(),
        "--memory",
        &format!("{}g", isolation.memory_gb),
        "-e",
        crate::job::JIT_CONFIG_ENV,
        "-e",
        "ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=false",
    ]
    .map(String::from)
    .into();
    match &isolation.sandbox {
        // Docker's seccomp profile would block what Docker inside the job needs. In a sandbox it
        // only filters calls to the sandbox's own kernel, never this machine's.
        Some(sandbox) => args.extend(
            [
                "--runtime",
                sandbox.runtime(),
                "--security-opt",
                "seccomp=unconfined",
                "--shm-size",
                "2g",
                "-e",
                &format!("RELAYRUNNER_DNS={}", isolation.dns.join(" ")),
            ]
            .map(String::from),
        ),
        None => args.extend(["--progress".into(), "none".into()]),
    }
    if let Some(Some(network)) = isolation.networks.get(slot as usize - 1) {
        args.extend(["--network".into(), network.clone()]);
    }
    if isolation.local_network {
        args.extend(["-e".into(), "RELAYRUNNER_LOCAL_NETWORK=1".into()]);
    }
    // A comma would end the mount's source early, so a path with one goes without a cache.
    if let Some(lease) = cache.filter(|l| !l.dir.to_string_lossy().contains(',')) {
        let (readonly, access) = match lease.access {
            cache::Access::Save => ("", "save"),
            cache::Access::ReadOnly => (",readonly", "read"),
        };
        args.extend([
            "--mount".into(),
            format!(
                "type=bind,source={},target={CACHE_MOUNT}{readonly}",
                lease.dir.display()
            ),
            "-e".into(),
            format!("RELAYRUNNER_CACHE={access}"),
        ]);
        // The start script loop-mounts it at /var/lib/docker. A colon would split the volume.
        // gVisor can't mount disk images, so Docker there starts empty, as on GitHub's runners.
        if let Some(disk) = lease.docker.as_ref().map(|d| d.display().to_string())
            && !disk.contains(':')
            && isolation.sandbox != Some(linux::Sandbox::Gvisor)
        {
            args.extend(["-v".into(), format!("{disk}:{DOCKER_DISK}")]);
        }
    }
    args.extend(
        [
            "--user",
            "0",
            "--cap-add",
            "ALL",
            &isolation.image,
            START_PATH,
        ]
        .map(String::from),
    );
    args
}

const DELETE_LIMIT: Duration = Duration::from_secs(60);

/// Deletes a job's VM after a run that didn't end cleanly. The first delete can fail while the
/// VM's processes are still being killed, so it gets a second try. Neither try may hang: the job's
/// slot isn't free until this returns.
pub async fn cleanup(route_id: &str, isolation: &Arc<Isolation>) {
    let name = container_name(route_id);
    let delete = if isolation.sandbox.is_some() {
        "rm"
    } else {
        "delete"
    };
    let args = [delete, "--force", name.as_str()];
    for _ in 0..2 {
        let call = call(&args, Some(&isolation.debug), false);
        if let Ok((Some(0), _)) = tokio::time::timeout(DELETE_LIMIT, call).await {
            return;
        }
    }
}

/// Apple's `container` CLI on a Mac, Docker's on Linux. Tests point RELAYRUNNER_CONTAINER at a
/// stand-in.
pub fn container_command() -> String {
    std::env::var("RELAYRUNNER_CONTAINER").unwrap_or_else(|_| {
        if cfg!(target_os = "linux") {
            "docker".into()
        } else {
            "container".into()
        }
    })
}

/// Runs a `container` command to the end and logs it. (exit code or None when it couldn't start,
/// what it printed unless `quiet`).
async fn call(args: &[&str], debug: Option<&DebugLog>, quiet: bool) -> (Option<i32>, String) {
    let command = container_command();
    let result = tokio::process::Command::new(&command)
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await;
    let (code, output) = match result {
        Ok(out) => {
            let text = if quiet {
                String::new()
            } else {
                format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
            };
            (out.status.code().or(Some(-1)), text)
        }
        Err(e) => (None, format!("{e}\n")),
    };
    if let Some(debug) = debug {
        debug.write(&format!(
            "$ {command} {}\n{output}exit {code:?}",
            args.join(" ")
        ));
    }
    (code, output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_its_own_vms() {
        assert!(is_job_vm(&container_name("66c487264dc8")));
        for other in [
            "relayrunner-db",
            "relayrunner-1",
            "postgres",
            "66c487264dc8",
        ] {
            assert!(!is_job_vm(other));
        }
    }

    #[test]
    fn tags_job_images_by_what_builds_them() {
        // A change to the Dockerfile or start script changes the tag, so the image is built again.
        let base = "ghcr.io/actions/actions-runner:2.330.0";
        assert_eq!(job_image(base, true), "relayrunner-runner:74f0dabb48c3");
        assert_eq!(job_image(base, false), "relayrunner-runner:17c67530192d");
    }

    #[test]
    fn starts_the_tool_again_only_where_jobs_ran_in_vms() {
        let home = std::env::temp_dir().join(format!("rr-start-{}", fastrand::u64(..)));
        std::fs::create_dir_all(&home).unwrap();
        // Never used VMs.
        assert!(!should_start_again(&home, State::Stopped));
        std::fs::write(home.join(IMAGES_FILE), "[]").unwrap();
        assert!(should_start_again(&home, State::Stopped));
        assert!(!should_start_again(&home, State::Ready));
        std::fs::write(home.join(DECLINED_FILE), "").unwrap();
        assert!(!should_start_again(&home, State::Stopped));
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn sizes_vms() {
        let gb = 1u64 << 30;
        assert_eq!(vm_size(2, Wanted::default(), 12, 36 * gb), (6, 9));
        assert_eq!(vm_size(8, Wanted::default(), 8, 16 * gb), (2, 2));
        assert_eq!(
            vm_size(
                1,
                Wanted {
                    cpus: Some(3),
                    memory_gb: Some(5)
                },
                8,
                16 * gb
            ),
            (3, 5)
        );
        assert_eq!(
            slots_for(
                Wanted {
                    cpus: Some(4),
                    memory_gb: None
                },
                12,
                36 * gb
            ),
            Some(3)
        );
        assert_eq!(slots_for(Wanted::default(), 12, 36 * gb), None);
        assert!(
            check_fits(
                Wanted {
                    cpus: None,
                    memory_gb: Some(20)
                },
                2,
                36 * gb
            )
            .is_err()
        );
        assert!(parse_size(Some("x"), None, 8, 16 * gb).is_err());
        assert!(parse_size(Some("9"), None, 8, 16 * gb).is_err());
        assert_eq!(
            parse_size(Some("2"), Some("4"), 8, 16 * gb).unwrap(),
            Wanted {
                cpus: Some(2),
                memory_gb: Some(4)
            }
        );
    }

    // `docker image prune -a` or a cleanup job can delete the image while `connect` stays open.
    #[cfg(unix)]
    #[tokio::test]
    async fn builds_a_deleted_job_image_again_once() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rr-image-{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let (tool, built, calls) = (dir.join("docker"), dir.join("built"), dir.join("calls"));
        std::fs::write(
            &tool,
            format!(
                "#!/bin/sh\necho \"$1\" >> {calls}\ncase \"$1\" in\n  image) [ -f {built} ] ;;\n  build) sleep 0.2; touch {built} ;;\nesac\n",
                calls = calls.display(),
                built = built.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        // SAFETY: no other test runs a container command.
        unsafe { std::env::set_var("RELAYRUNNER_CONTAINER", &tool) };
        let isolation = Isolation {
            sandbox: Some(linux::Sandbox::Gvisor),
            dns: Vec::new(),
            base: "b".into(),
            image: job_image("b", true),
            local_network: false,
            debug: DebugLog {
                path: "/dev/null".into(),
            },
            runner_version: "2.330.0".into(),
            cpus: 1,
            memory_gb: 1,
            networks: Vec::new(),
            cache: None,
        };
        let signals = Signals::default();
        // Two jobs that start together share one build.
        let (one, two) = tokio::join!(
            ensure_image(&isolation, &signals),
            ensure_image(&isolation, &signals)
        );
        assert!(one.is_ok() && two.is_ok());
        let calls = std::fs::read_to_string(&calls).unwrap();
        assert_eq!(calls.lines().filter(|c| *c == "build").count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // VMs run only on macOS and Linux; Windows refuses isolation before any of this runs.
    #[cfg(unix)]
    #[test]
    fn names_containers_and_builds_run_args() {
        assert_eq!(container_name("RT_1.ab"), "relayrunner-rt-1-ab");
        let isolation = Isolation {
            sandbox: None,
            dns: Vec::new(),
            base: "b".into(),
            image: "relayrunner-runner:x".into(),
            local_network: true,
            debug: DebugLog {
                path: "/dev/null".into(),
            },
            runner_version: "2.330.0".into(),
            cpus: 4,
            memory_gb: 8,
            networks: vec![Some(network_name(1)), None],
            cache: None,
        };
        let args = run_args("rt_1", 1, &isolation, None).join(" ");
        assert_eq!(
            args,
            "run --rm --name relayrunner-rt-1 --cpus 4 --memory 8g -e ACTIONS_RUNNER_INPUT_JITCONFIG -e ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=false --progress none --network relayrunner-slot-1 -e RELAYRUNNER_LOCAL_NETWORK=1 --user 0 --cap-add ALL relayrunner-runner:x /usr/local/bin/relayrunner-start"
        );
        // On Linux, Docker runs the job under the sandbox's runtime.
        let sandboxed = Isolation {
            sandbox: Some(linux::Sandbox::Gvisor),
            dns: vec!["10.0.0.2".into(), "1.1.1.1".into()],
            ..isolation.clone()
        };
        assert_eq!(
            run_args("rt_1", 1, &sandboxed, None).join(" "),
            "run --rm --name relayrunner-rt-1 --cpus 4 --memory 8g -e ACTIONS_RUNNER_INPUT_JITCONFIG -e ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=false --runtime relayrunner-gvisor --security-opt seccomp=unconfined --shm-size 2g -e RELAYRUNNER_DNS=10.0.0.2 1.1.1.1 --network relayrunner-slot-1 -e RELAYRUNNER_LOCAL_NETWORK=1 --user 0 --cap-add ALL relayrunner-runner:x /usr/local/bin/relayrunner-start"
        );
        // A slot without a network of its own runs on Apple's default network.
        assert!(!run_args("rt_1", 2, &isolation, None).contains(&"--network".to_string()));
        // A job that saves mounts its repo's cache read-write; any other, read-only.
        let home = std::env::temp_dir().join(format!("rr-args-{}", fastrand::u64(..)));
        let caches = cache::Cache::new(
            home.clone(),
            cache::Limits {
                docker_gb: Some(1),
                ..cache::Limits::default()
            },
        );
        let saving = caches.lease("acme/app", true).unwrap();
        let reading = caches.lease("acme/app", true).unwrap();
        let mount = |lease| {
            let args = run_args("rt_1", 2, &isolation, Some(lease));
            let at = args.iter().position(|a| a == "--mount").unwrap();
            format!("{} {}", args[at + 1], args[at + 3])
        };
        let dir = home.join("acme").join("app").display().to_string();
        assert_eq!(
            mount(&saving),
            format!("type=bind,source={dir},target=/relayrunner/shared RELAYRUNNER_CACHE=save")
        );
        assert_eq!(
            mount(&reading),
            format!(
                "type=bind,source={dir},target=/relayrunner/shared,readonly RELAYRUNNER_CACHE=read"
            )
        );
        let args = run_args("rt_1", 2, &isolation, Some(&saving));
        let at = args.iter().position(|a| a.ends_with(DOCKER_DISK)).unwrap();
        assert_eq!(args[at - 1], "-v");
        assert_eq!(
            args[at],
            format!("{}.docker:{DOCKER_DISK}", home.join("acme/app").display())
        );
        assert_eq!(network_subnet(1), "192.168.65.0/24");
        assert_eq!(network_subnet(MOST_NETWORKS), "192.168.127.0/24");
        assert_eq!(network_subnet_v6(MOST_NETWORKS), "fd72:656c:6179:3f::/64");
    }
}
