//! Isolated jobs on Linux: Docker runs each job's container under gVisor (`runsc`), which puts a
//! kernel of its own, in user space, between the job and this machine. It needs nothing but
//! Docker, so it works on cloud VMs without KVM too. A plain Docker container shares the kernel,
//! and Docker inside it would need `--privileged`, so it never counts as isolated.
//!
//! Kata Containers (a VM per container) was tried too: it needs KVM and a 1 GB install, Docker
//! inside it couldn't use overlay storage on its shared filesystem, and builds ran 2 to 4 times
//! slower than in gVisor on GitHub's (nested) runners.
//!
//! `relayrunner sandbox setup` registers gVisor with Docker as `relayrunner-gvisor`, with the
//! flags jobs need, so a `runsc` someone set up for their own containers keeps its flags.

use super::State;

/// The Docker runtime `relayrunner sandbox setup` registers.
pub const GVISOR: &str = "relayrunner-gvisor";
/// What jobs need from gVisor: raw and packet sockets for Docker's networking inside the sandbox,
/// and set-user-ID binaries for `sudo`.
pub const GVISOR_FLAGS: [&str; 3] = ["--net-raw", "--allow-packet-socket-write", "--allow-suid"];
/// Each slot's Docker network gets a bridge named rr-slot<n>, which the firewall matches.
pub const BRIDGE_PREFIX: &str = "rr-slot";
const FIREWALL_SCRIPT: &str = "/usr/local/libexec/relayrunner-firewall";
const FIREWALL_UNIT: &str = "/etc/systemd/system/relayrunner-firewall.service";
const DOCS: &str = "https://relayrunner.dev/docs/runners/self-hosted#isolated-jobs-on-linux";

/// Which sandbox a machine's jobs run in. gVisor is the only one for now.
#[derive(Debug, Clone, PartialEq)]
pub enum Sandbox {
    Gvisor,
}

impl Sandbox {
    pub fn runtime(&self) -> &str {
        GVISOR
    }

    /// How `connect` names what each job runs in.
    pub fn noun(&self) -> &'static str {
        "gVisor sandbox"
    }
}

/// What Docker answered, as far as isolated jobs care.
#[derive(Debug, Clone, PartialEq)]
pub enum Docker {
    /// No `docker` command.
    Missing,
    /// The daemon isn't running.
    Stopped,
    /// The daemon runs, but this user can't reach its socket.
    NoAccess,
    /// Docker works, with no sandbox runtime set up for jobs.
    NoSandbox,
    Ready(Sandbox),
}

impl Docker {
    pub fn state(&self) -> State {
        match self {
            Docker::Missing => State::Missing,
            Docker::Stopped => State::Stopped,
            Docker::NoAccess => State::NoAccess,
            Docker::NoSandbox => State::NoSandbox,
            Docker::Ready(_) => State::Ready,
        }
    }
}

/// Reads Docker's runtimes.
pub async fn detect() -> Docker {
    let command = super::container_command();
    let output = tokio::process::Command::new(&command)
        .args(["info", "--format", "{{json .Runtimes}}"])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = match tokio::time::timeout(std::time::Duration::from_secs(10), output).await {
        Ok(Ok(output)) => output,
        Ok(Err(_)) => return Docker::Missing,
        Err(_) => return Docker::Stopped,
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    from_info(output.status.success(), &stdout, &stderr)
}

/// `detect` without running anything, for tests.
pub fn from_info(ok: bool, stdout: &str, stderr: &str) -> Docker {
    if !ok || stdout.trim().is_empty() || stdout.trim() == "null" {
        return if stderr.contains("permission denied") {
            Docker::NoAccess
        } else {
            Docker::Stopped
        };
    }
    let runtimes: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(stdout.trim()).unwrap_or_default();
    if runtimes.contains_key(GVISOR) {
        Docker::Ready(Sandbox::Gvisor)
    } else {
        Docker::NoSandbox
    }
}

/// What `connect` says when jobs run on this machine itself because no sandbox is set up.
pub fn setup_hint(state: State) -> Option<String> {
    let step = match state {
        State::Missing => format!(
            "install Docker (https://docs.docker.com/engine/install/), then run `relayrunner sandbox setup`. See {DOCS}"
        ),
        State::Stopped => "start Docker with `sudo systemctl start docker`".into(),
        State::NoAccess => "let your user run Docker with `sudo usermod -aG docker $USER`, then sign out and back in".into(),
        State::NoSandbox => "run `relayrunner sandbox setup`".into(),
        State::Ready | State::Unsupported => return None,
    };
    Some(format!(
        "Jobs run on this machine itself, where they can read your files. To run each job in a sandbox of its own, {step}."
    ))
}

/// The commands `relayrunner sandbox setup` runs with sudo: gVisor from its apt repository, then
/// registered with Docker under our name and flags, which `runsc install` merges into
/// /etc/docker/daemon.json.
pub fn setup_script(apt: bool) -> String {
    let install = if apt {
        "curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo \"deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main\" > /etc/apt/sources.list.d/gvisor.list
apt-get update -qq
apt-get install -y -qq runsc
"
    } else {
        // Elsewhere, gVisor's own release, checked against its checksum. runsc finds the helpers
        // in gvisor-bin beside it.
        "dir=$(mktemp -d)
url=https://storage.googleapis.com/gvisor/releases/release/latest/$(uname -m)
curl -fsSL \"$url/gvisor.tar.bz2\" -o \"$dir/gvisor.tar.bz2\"
curl -fsSL \"$url/gvisor.tar.bz2.sha512\" -o \"$dir/gvisor.tar.bz2.sha512\"
(cd \"$dir\" && sha512sum -c gvisor.tar.bz2.sha512)
rm -rf /usr/local/lib/gvisor && mkdir -p /usr/local/lib/gvisor
tar -xjf \"$dir/gvisor.tar.bz2\" -C /usr/local/lib/gvisor
ln -sf /usr/local/lib/gvisor/runsc /usr/local/lib/gvisor/containerd-shim-runsc-v1 /usr/local/bin/
rm -rf \"$dir\"
"
    };
    format!(
        "set -e\n{install}runsc install --runtime {GVISOR} -- {}\nsystemctl reload docker 2>/dev/null || systemctl restart docker\n{}",
        GVISOR_FLAGS.join(" "),
        firewall_install()
    )
}

/// The firewall on this machine for sandboxed jobs, from outside the sandbox where no job can reach
/// it. Each job also blocks the same addresses from inside its sandbox, but Docker in a job can
/// lift those rules. Traffic from a job network (an rr-slot bridge) may answer connections and
/// reach the internet and DNS, and nothing else: no private or link-local address, so not the
/// cloud's metadata service, and not this machine itself. Docker evaluates DOCKER-USER before its own
/// rules for everything it forwards. A service runs the rules at startup, after Docker, which
/// keeps DOCKER-USER's rules across its restarts.
pub fn firewall_rules() -> String {
    let private = "10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16";
    format!(
        r#"#!/bin/sh
# Installed by `relayrunner sandbox setup`. Keeps sandboxed jobs off this machine and its network.
set -e
for ipt in iptables ip6tables; do
  $ipt -N RELAYRUNNER 2>/dev/null || $ipt -F RELAYRUNNER
  $ipt -A RELAYRUNNER -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
done
# Name lookups go wherever this machine's resolvers are, often a private address in a cloud.
iptables -A RELAYRUNNER -p udp --dport 53 -j RETURN
iptables -A RELAYRUNNER -p tcp --dport 53 -j RETURN
for net in {private}; do
  iptables -A RELAYRUNNER -d "$net" -j DROP
done
iptables -A RELAYRUNNER -j RETURN
ip6tables -A RELAYRUNNER -j DROP
for ipt in iptables ip6tables; do
  $ipt -N DOCKER-USER 2>/dev/null || true
  $ipt -C DOCKER-USER -i {BRIDGE_PREFIX}+ -j RELAYRUNNER 2>/dev/null || $ipt -I DOCKER-USER -i {BRIDGE_PREFIX}+ -j RELAYRUNNER
  $ipt -N RELAYRUNNER-HOST 2>/dev/null || $ipt -F RELAYRUNNER-HOST
  $ipt -A RELAYRUNNER-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  $ipt -A RELAYRUNNER-HOST -p udp --dport 53 -j ACCEPT
  $ipt -A RELAYRUNNER-HOST -p tcp --dport 53 -j ACCEPT
  $ipt -A RELAYRUNNER-HOST -j DROP
  $ipt -C INPUT -i {BRIDGE_PREFIX}+ -j RELAYRUNNER-HOST 2>/dev/null || $ipt -I INPUT -i {BRIDGE_PREFIX}+ -j RELAYRUNNER-HOST
done
"#
    )
}

fn firewall_unit() -> String {
    format!(
        "[Unit]\nDescription=RelayRunner firewall for sandboxed jobs\nAfter=docker.service\nWants=docker.service\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart={FIREWALL_SCRIPT}\n\n[Install]\nWantedBy=multi-user.target\n"
    )
}

/// Writes the firewall and its service, and turns both on.
fn firewall_install() -> String {
    format!(
        "mkdir -p \"$(dirname {FIREWALL_SCRIPT})\"\ncat > {FIREWALL_SCRIPT} <<'RELAYRUNNER_EOF'\n{}RELAYRUNNER_EOF\nchmod 755 {FIREWALL_SCRIPT}\ncat > {FIREWALL_UNIT} <<'RELAYRUNNER_EOF'\n{}RELAYRUNNER_EOF\nsystemctl daemon-reload\nsystemctl enable relayrunner-firewall.service >/dev/null 2>&1 || true\n{FIREWALL_SCRIPT}\n",
        firewall_rules(),
        firewall_unit()
    )
}

/// Takes the firewall's rules out and removes its service.
fn firewall_remove() -> String {
    format!(
        r#"systemctl disable relayrunner-firewall.service >/dev/null 2>&1 || true
for ipt in iptables ip6tables; do
  while $ipt -D DOCKER-USER -i {BRIDGE_PREFIX}+ -j RELAYRUNNER 2>/dev/null; do :; done
  while $ipt -D INPUT -i {BRIDGE_PREFIX}+ -j RELAYRUNNER-HOST 2>/dev/null; do :; done
  for chain in RELAYRUNNER RELAYRUNNER-HOST; do
    $ipt -F $chain 2>/dev/null || true
    $ipt -X $chain 2>/dev/null || true
  done
done
rm -f {FIREWALL_SCRIPT} {FIREWALL_UNIT}
systemctl daemon-reload
"#
    )
}

/// `relayrunner firewall [on|off]` on Linux: the same firewall `sandbox setup` installs.
pub fn firewall_command(state: Option<&str>) -> Result<(), crate::error::Error> {
    use crate::error::Error;
    let sudo = |script: &str| {
        println!("This needs your password, to change this machine's firewall.");
        std::process::Command::new("sudo")
            .args(["/bin/sh", "-c", script])
            .status()
            .is_ok_and(|s| s.success())
    };
    match state {
        None if firewall_installed() => println!(
            "The firewall on this machine is on. Sandboxed jobs can reach the internet, not this machine or your local network.\nTurn it off with `relayrunner firewall off`."
        ),
        None => println!(
            "The firewall on this machine is off. Sandboxed jobs rely on the rules inside each sandbox, which a job using Docker can remove.\nTurn it on with `relayrunner firewall on`."
        ),
        Some("on") => {
            if !sudo(&firewall_install()) {
                return Err(Error::new(
                    "FIREWALL_FAILED",
                    "Couldn't turn the firewall on.",
                ));
            }
            println!(
                "The firewall on this machine is on. Sandboxed jobs can reach the internet, not this machine or your local network."
            );
        }
        Some("off") => {
            if !sudo(&firewall_remove()) {
                return Err(Error::new(
                    "FIREWALL_FAILED",
                    "Couldn't turn the firewall off.",
                ));
            }
            println!("The firewall on this machine is off.");
        }
        Some(other) => {
            return Err(Error::new(
                "USAGE",
                format!("Unknown firewall state `{other}`. Use `on` or `off`."),
            ));
        }
    }
    Ok(())
}

/// The name servers jobs in a sandbox use. Docker answers lookups on a job's own network from a
/// resolver at 127.0.0.11 that it reaches with iptables rules gVisor's network never sees, so
/// start.sh writes these into the job's resolv.conf instead. They're this machine's upstream
/// servers, as Docker picks them for its default network: systemd-resolved's own list when it
/// runs, never a loopback address, and Google's when nothing else is left.
pub fn host_dns() -> Vec<String> {
    let read = |path: &str| std::fs::read_to_string(path).unwrap_or_default();
    upstream_dns(
        &read("/run/systemd/resolve/resolv.conf"),
        &read("/etc/resolv.conf"),
    )
}

fn upstream_dns(resolved: &str, etc: &str) -> Vec<String> {
    let servers = |conf: &str| -> Vec<String> {
        conf.lines()
            .filter_map(|l| l.trim().strip_prefix("nameserver"))
            .map(str::trim)
            .filter(|ip| {
                ip.parse::<std::net::Ipv4Addr>()
                    .is_ok_and(|ip| !ip.is_loopback())
            })
            .map(String::from)
            .collect()
    };
    [servers(resolved), servers(etc)]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_else(|| vec!["8.8.8.8".into(), "8.8.4.4".into()])
}

/// Whether Docker's config names our gVisor runtime, without asking Docker: for checks that can't
/// wait on it.
pub fn sandbox_registered() -> bool {
    std::fs::read_to_string("/etc/docker/daemon.json").is_ok_and(|c| c.contains(GVISOR))
}

/// Whether `relayrunner sandbox setup` installed the firewall.
pub fn firewall_installed() -> bool {
    std::path::Path::new(FIREWALL_SCRIPT).exists()
}

/// `relayrunner sandbox [setup]`: shows whether jobs on this machine run in a sandbox, or sets
/// gVisor up for them with sudo.
pub async fn command(arg: Option<&str>) -> Result<(), crate::error::Error> {
    use crate::error::Error;
    if !cfg!(target_os = "linux") {
        return Err(Error::new(
            "USAGE",
            "`relayrunner sandbox` is for Linux. On a Mac, jobs run in VMs with Apple's container tool.",
        ));
    }
    match (arg, detect().await) {
        (None, Docker::Ready(sandbox)) => {
            println!(
                "Jobs on this machine run in a {} each. `relayrunner connect` uses it.",
                sandbox.noun()
            );
            if !firewall_installed() {
                println!(
                    "The firewall that keeps jobs off this machine and your network isn't installed. Run `relayrunner sandbox setup` to add it."
                );
            }
            Ok(())
        }
        (None, other) => {
            println!(
                "{}",
                setup_hint(other.state()).unwrap_or_default().replace(
                    "Jobs run on this machine itself, where they can read your files. To run each job in a sandbox of its own,",
                    "Jobs on this machine run without a sandbox. To run each job in one,"
                )
            );
            Ok(())
        }
        (Some("setup"), Docker::Missing) => Err(Error::new(
            "SANDBOX_SETUP",
            "The sandbox runs through Docker. Install Docker (https://docs.docker.com/engine/install/), then run `relayrunner sandbox setup` again.",
        )),
        (Some("setup"), Docker::Stopped) => Err(Error::new(
            "SANDBOX_SETUP",
            "Docker isn't running. Start it with `sudo systemctl start docker`, then run `relayrunner sandbox setup` again.",
        )),
        (Some("setup"), _) => {
            let apt = std::path::Path::new("/usr/bin/apt-get").exists();
            println!(
                "Installing gVisor and registering it with Docker as {GVISOR}. This needs your password."
            );
            let ok = std::process::Command::new("sudo")
                .args(["/bin/sh", "-c", &setup_script(apt)])
                .status()
                .is_ok_and(|s| s.success());
            if !ok {
                return Err(Error::new(
                    "SANDBOX_SETUP",
                    format!("Couldn't set up gVisor. See {DOCS} for the steps by hand."),
                ));
            }
            match detect().await {
                Docker::Ready(sandbox) => {
                    println!(
                        "Jobs now run in a {} each. Run `relayrunner connect` to start taking jobs.",
                        sandbox.noun()
                    );
                    Ok(())
                }
                Docker::NoAccess => {
                    println!(
                        "gVisor is set up. To use it, let your user run Docker with `sudo usermod -aG docker $USER`, then sign out and back in."
                    );
                    Ok(())
                }
                _ => Err(Error::new(
                    "SANDBOX_SETUP",
                    format!(
                        "gVisor installed, but Docker doesn't list it yet. Restart Docker with `sudo systemctl restart docker`. See {DOCS}."
                    ),
                )),
            }
        }
        (Some(_), _) => Err(Error::new(
            "USAGE",
            "Use `relayrunner sandbox` or `relayrunner sandbox setup`.",
        )),
    }
}

/// `docker stats --format json` for one container: CPU as a share of `cpus`, and memory in bytes.
pub fn stats_reading(json: &str, cpus: u32) -> Option<(f64, u64)> {
    let stats: serde_json::Value = serde_json::from_str(json.lines().next()?).ok()?;
    let cpu: f64 = stats["CPUPerc"]
        .as_str()?
        .trim_end_matches('%')
        .parse()
        .ok()?;
    let used = stats["MemUsage"].as_str()?.split('/').next()?.trim();
    Some((cpu / 100.0 / f64::from(cpus.max(1)), bytes(used)?))
}

/// Docker's sizes, such as `1.5GiB` or `300MB`.
fn bytes(text: &str) -> Option<u64> {
    let at = text
        .find(|c: char| c.is_ascii_alphabetic())
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(at);
    let number: f64 = number.trim().parse().ok()?;
    let scale = match unit.trim() {
        "" | "B" => 1.0,
        "KiB" => 1024.0,
        "MiB" => 1024.0 * 1024.0,
        "GiB" => 1024.0 * 1024.0 * 1024.0,
        "TiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "kB" | "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        _ => return None,
    };
    Some((number * scale) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_dockers_runtimes() {
        let runc = r#"{"io.containerd.runc.v2":{"path":"runc"},"runc":{"path":"runc"}}"#;
        assert_eq!(from_info(true, runc, ""), Docker::NoSandbox);
        let gvisor = r#"{"runc":{"path":"runc"},"relayrunner-gvisor":{"path":"/usr/bin/runsc","runtimeArgs":["--net-raw"]}}"#;
        assert_eq!(from_info(true, gvisor, ""), Docker::Ready(Sandbox::Gvisor));
        // Someone's own runsc, without our flags, doesn't count.
        let theirs = r#"{"runsc":{"path":"/usr/bin/runsc"}}"#;
        assert_eq!(from_info(true, theirs, ""), Docker::NoSandbox);
        let denied = "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock";
        assert_eq!(from_info(false, "", denied), Docker::NoAccess);
        assert_eq!(
            from_info(false, "", "Cannot connect to the Docker daemon"),
            Docker::Stopped
        );
    }

    #[test]
    fn hints_at_the_next_step() {
        assert!(
            setup_hint(State::NoSandbox)
                .unwrap()
                .contains("relayrunner sandbox setup")
        );
        assert!(
            setup_hint(State::Missing)
                .unwrap()
                .starts_with("Jobs run on this machine itself")
        );
        assert_eq!(setup_hint(State::Ready), None);
    }

    #[test]
    fn registers_gvisor_with_our_flags() {
        let script = setup_script(true);
        assert!(script.contains(
            "runsc install --runtime relayrunner-gvisor -- --net-raw --allow-packet-socket-write --allow-suid"
        ));
        assert!(setup_script(false).contains("sha512sum -c gvisor.tar.bz2.sha512"));
    }

    #[test]
    fn finds_upstream_name_servers() {
        let stub = "nameserver 127.0.0.53\noptions edns0\n";
        let resolved =
            "# managed\nnameserver 10.0.0.2\nnameserver 2001:db8::1\nnameserver 1.1.1.1\n";
        assert_eq!(upstream_dns(resolved, stub), ["10.0.0.2", "1.1.1.1"]);
        assert_eq!(
            upstream_dns("", "nameserver 192.168.1.1\n"),
            ["192.168.1.1"]
        );
        assert_eq!(upstream_dns("", stub), ["8.8.8.8", "8.8.4.4"]);
    }

    #[test]
    fn removes_the_firewall() {
        let script = firewall_remove();
        assert!(script.contains("-D DOCKER-USER -i rr-slot+ -j RELAYRUNNER"));
        assert!(script.contains("-D INPUT -i rr-slot+ -j RELAYRUNNER-HOST"));
        assert!(script.contains("rm -f /usr/local/libexec/relayrunner-firewall"));
    }

    #[test]
    fn firewalls_job_bridges() {
        let rules = firewall_rules();
        assert!(rules.contains("-I DOCKER-USER -i rr-slot+ -j RELAYRUNNER"));
        assert!(rules.contains("-I INPUT -i rr-slot+ -j RELAYRUNNER-HOST"));
        assert!(rules.contains("for net in 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16"));
        let script = setup_script(true);
        assert!(script.contains("systemctl enable relayrunner-firewall.service"));
        assert!(script.ends_with("/usr/local/libexec/relayrunner-firewall\n"));
    }

    #[test]
    fn reads_docker_stats() {
        let json =
            r#"{"CPUPerc":"150.00%","MemUsage":"1.5GiB / 7.6GiB","Name":"relayrunner-rt-1"}"#;
        let (cpu, memory) = stats_reading(json, 2).unwrap();
        assert!((cpu - 0.75).abs() < 1e-9);
        assert_eq!(memory, 1_610_612_736);
        assert_eq!(bytes("300MB"), Some(300_000_000));
        assert_eq!(bytes("12B"), Some(12));
        assert_eq!(stats_reading("not json", 2), None);
    }
}
