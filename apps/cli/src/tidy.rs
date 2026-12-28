//! Keeps what `connect` leaves on disk small: old runner versions, files a job left when `connect`
//! stopped partway through one, and logs.

use crate::install::{self, RUN_SCRIPT};
use crate::job;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Where something goes, in one rename, before it's deleted, so nothing ever sees half of it.
const TRASH: &str = ".trash-";

/// A runner's own logs in `_diag`: how long they're kept, and how much of them per slot.
const LOG_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const LOG_BYTES: u64 = 50 << 20;

/// Before going online: deletes runner versions other than `current`, downloads and copies that
/// never finished, slots past `slots`, and what jobs left in the others. `current` is None when
/// jobs run in VMs, and then the newest version stays. Moving things aside is quick; deleting them
/// happens on a thread of its own.
pub async fn at_start(runners: &Path, current: Option<&str>, slots: u32) {
    let Some(commands) = commands().await else {
        return;
    };
    let (root, current) = (runners.to_path_buf(), current.map(str::to_owned));
    let _ = tokio::task::spawn_blocking(move || {
        for name in names(&root) {
            if name.starts_with(".install-") {
                set_aside(&root, &root.join(name));
            }
        }
        old_versions(&root, current.as_deref(), &commands);
        if let Some(version) = current {
            leftovers(&root, &root.join(version), slots, &commands);
        }
        empty_trash(root);
    })
    .await;
}

/// While online: deletes runner versions no job uses any more, after an update.
pub async fn after_update(runners: &Path, current: &str) {
    let Some(commands) = commands().await else {
        return;
    };
    let (root, current) = (runners.to_path_buf(), current.to_owned());
    let _ = tokio::task::spawn_blocking(move || {
        old_versions(&root, Some(&current), &commands);
        empty_trash(root);
    })
    .await;
}

/// Every running process's command line. A job's runner outlives a `connect` that crashed, so its
/// folder has to stay. None when they can't be listed, and then nothing is deleted.
#[cfg(unix)]
async fn commands() -> Option<String> {
    crate::sys::run("ps", &["-A", "-ww", "-o", "command="]).await
}

/// Windows refuses to move a folder with a running program in it, so there's no need to look.
#[cfg(not(unix))]
async fn commands() -> Option<String> {
    Some(String::new())
}

fn runs_from(dir: &Path, commands: &str) -> bool {
    // The runner's scripts resolve symlinks on the way to it.
    let real = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    [dir, &real].iter().any(|d| {
        let prefix = format!("{}{}", d.display(), std::path::MAIN_SEPARATOR);
        commands.contains(&prefix)
    })
}

fn locked(slot: &Path) -> bool {
    job::lock_holder(&slot.join("job.lock")).is_some()
}

fn in_use(runner: &Path, commands: &str) -> bool {
    runs_from(runner, commands) || slot_dirs(runner).iter().any(|(_, slot)| locked(slot))
}

fn old_versions(root: &Path, current: Option<&str>, commands: &str) {
    let installed = install::installed(root);
    let Some(keep) = current
        .map(str::to_owned)
        .or_else(|| installed.first().map(|r| r.version.clone()))
    else {
        return;
    };
    // Without the one to keep, there's nothing to fall back to when GitHub can't be reached.
    if !root.join(&keep).join(RUN_SCRIPT).exists() {
        return;
    }
    for old in installed.iter().filter(|r| r.version != keep) {
        if !in_use(&old.dir, commands) {
            set_aside(root, &old.dir);
        }
    }
}

fn leftovers(root: &Path, runner: &Path, slots: u32, commands: &str) {
    for name in names(runner) {
        if name.starts_with(".slot-") {
            set_aside(root, &runner.join(name));
        }
    }
    for (n, slot) in slot_dirs(runner) {
        if runs_from(&slot, commands) || locked(&slot) {
            continue;
        }
        if n > slots {
            set_aside(root, &slot);
            continue;
        }
        // Windows only protects the folder as a whole. The slot's next job deletes these there.
        if cfg!(unix) {
            for name in job::JOB_STATE {
                set_aside(root, &slot.join(name));
            }
        }
        trim_runner_logs(&slot);
    }
}

fn names(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .collect()
}

fn slot_dirs(runner: &Path) -> Vec<(u32, PathBuf)> {
    names(runner)
        .into_iter()
        .filter_map(|name| {
            let n = name.strip_prefix("slot-")?.parse().ok()?;
            Some((n, runner.join(name)))
        })
        .collect()
}

fn set_aside(root: &Path, path: &Path) {
    let trash = root.join(format!("{TRASH}{:016x}", fastrand::u64(..)));
    let _ = std::fs::rename(path, trash);
}

/// Also finishes what an earlier run didn't get to.
fn empty_trash(root: PathBuf) {
    std::thread::spawn(move || {
        for name in names(&root) {
            if name.starts_with(TRASH) {
                let path = root.join(name);
                let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
            }
        }
    });
}

/// Deletes the logs a slot's runner wrote more than a week ago, then the oldest until the rest fit.
pub fn trim_runner_logs(slot: &Path) {
    trim_logs(&slot.join("_diag"), LOG_AGE, LOG_BYTES);
}

fn trim_logs(dir: &Path, age: Duration, limit: u64) {
    let mut files = Vec::new();
    list_files(dir, &mut files);
    files.sort_by_key(|(_, modified, _)| std::cmp::Reverse(*modified));
    let now = SystemTime::now();
    let mut total = 0;
    for (path, modified, size) in files {
        total += size;
        let old = now.duration_since(modified).is_ok_and(|since| since > age);
        if old || total > limit {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn list_files(dir: &Path, files: &mut Vec<(PathBuf, SystemTime, u64)>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        // Never through a symlink.
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            list_files(&entry.path(), files);
        } else if let Ok(modified) = meta.modified() {
            files.push((entry.path(), modified, meta.len()));
        }
    }
}

/// `connect.log` becomes `connect.1.log`, over the one before it, once it's past `limit`.
pub fn rotate(log: &Path, limit: u64) {
    if std::fs::metadata(log).is_ok_and(|m| m.len() > limit) {
        let _ = std::fs::rename(log, log.with_extension("1.log"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Root(PathBuf);

    impl Root {
        fn new() -> Root {
            let dir = std::env::temp_dir().join(format!("rr-tidy-{:x}", fastrand::u64(..)));
            std::fs::create_dir_all(&dir).unwrap();
            Root(dir)
        }

        fn file(&self, path: &str, size: usize) -> PathBuf {
            let file = self.0.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, vec![b'x'; size]).unwrap();
            file
        }

        fn has(&self, path: &str) -> bool {
            self.0.join(path).exists()
        }
    }

    impl Drop for Root {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn runner(root: &Root, version: &str) {
        root.file(&format!("{version}/{RUN_SCRIPT}"), 1);
    }

    #[test]
    fn deletes_versions_no_job_uses() {
        let root = Root::new();
        for version in ["2.329.0", "2.330.0", "2.331.0", "2.332.0"] {
            runner(&root, version);
        }
        root.file("notes/mine.txt", 1);
        // One has a job of ours, another a runner that outlived a crash.
        std::fs::create_dir_all(root.0.join("2.330.0/slot-1")).unwrap();
        assert!(job::take_lock(&root.0.join("2.330.0/slot-1/job.lock")));
        let commands = format!(
            "{}/2.331.0/slot-2/bin/Runner.Listener run",
            root.0.display()
        );
        old_versions(&root.0, Some("2.332.0"), &commands);
        assert!(!root.has("2.329.0"));
        assert!(root.has("2.330.0") && root.has("2.331.0") && root.has("2.332.0"));
        assert!(root.has("notes/mine.txt"));
    }

    #[test]
    fn keeps_the_newest_version_when_none_is_current() {
        let root = Root::new();
        runner(&root, "2.9.0");
        runner(&root, "2.10.0");
        old_versions(&root.0, None, "");
        assert!(root.has("2.10.0") && !root.has("2.9.0"));
        // The current one isn't installed, so the rest stay.
        old_versions(&root.0, Some("2.11.0"), "");
        assert!(root.has("2.10.0"));
    }

    #[test]
    fn deletes_what_a_job_left_unless_its_runner_is_still_going() {
        let root = Root::new();
        runner(&root, "2.330.0");
        for slot in 1..=3 {
            root.file(&format!("2.330.0/slot-{slot}/{RUN_SCRIPT}"), 1);
            root.file(&format!("2.330.0/slot-{slot}/_work/app/file"), 1);
        }
        root.file("2.330.0/.slot-9-9/half", 1);
        let runner = root.0.join("2.330.0");
        let commands = format!("{}/slot-2/bin/Runner.Listener run", runner.display());
        leftovers(&root.0, &runner, 2, &commands);
        assert!(!root.has("2.330.0/slot-1/_work"));
        assert!(root.has(&format!("2.330.0/slot-1/{RUN_SCRIPT}")));
        assert!(root.has("2.330.0/slot-2/_work/app/file"));
        assert!(!root.has("2.330.0/slot-3"));
        assert!(!root.has("2.330.0/.slot-9-9"));
    }

    #[test]
    fn trims_logs_by_age_and_size() {
        let root = Root::new();
        let now = SystemTime::now();
        for (name, days, size) in [("a", 0, 40), ("pages/b", 1, 40), ("c", 2, 40), ("d", 9, 1)] {
            let path = root.file(&format!("_diag/{name}.log"), size);
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(now - Duration::from_secs(days * 86_400))
                .unwrap();
        }
        trim_logs(&root.0.join("_diag"), LOG_AGE, 100);
        assert!(root.has("_diag/a.log") && root.has("_diag/pages/b.log"));
        assert!(!root.has("_diag/c.log") && !root.has("_diag/d.log"));
    }

    #[test]
    fn rotates_a_log_past_its_limit() {
        let root = Root::new();
        let log = root.file("isolated.log", 10);
        rotate(&log, 10);
        assert!(log.exists());
        rotate(&log, 9);
        assert!(!log.exists() && root.has("isolated.1.log"));
    }
}
