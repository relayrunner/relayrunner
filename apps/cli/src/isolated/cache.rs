//! Tool caches that VM jobs keep between runs, one folder per repo under ~/.relayrunner/cache.
//!
//! A job from the repo's default branch, started by a push, a schedule or by hand (the gateway's
//! `savesCache`), mounts its repo's folder read-write and saves to it. Every other job mounts the
//! folder read-only, under a layer inside the VM that's thrown away with it, so a pull request
//! can't plant something a later release build picks up. The Mac enforces read-only: root in the
//! VM can't write through it.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const GB: u64 = 1 << 30;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// Where a clear moves a cache before deleting it, so no job ever mounts a half-deleted one.
const CLEARING: &str = ".clearing-";

/// When caches are cleared. The defaults match GitHub's for actions/cache (10 GB a repo, cleared
/// after 7 days unused), with a cap on all of them so they can't fill the disk.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Limits {
    pub repo_gb: u64,
    pub total_gb: u64,
    pub days: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            repo_gb: 10,
            total_gb: 20,
            days: 7,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Access {
    Save,
    ReadOnly,
}

/// How many jobs have a repo's cache mounted, so it's never cleared under one.
#[derive(Debug, Default)]
struct InUse {
    readers: u32,
    saving: bool,
}

#[derive(Debug)]
pub struct Cache {
    root: PathBuf,
    limits: Limits,
    in_use: Mutex<HashMap<String, InUse>>,
    trimming: AtomicBool,
}

/// A repo's cache, mounted in one job's VM until this is dropped or finished.
pub struct Lease {
    cache: Arc<Cache>,
    repo: String,
    pub dir: PathBuf,
    pub access: Access,
}

impl Lease {
    /// Ends the lease once the VM is gone. A job that saved may have taken caches over their
    /// limits, so they're trimmed in the background.
    pub fn finish(self) {
        let cache = (self.access == Access::Save).then(|| self.cache.clone());
        drop(self);
        if let Some(cache) = cache {
            cache.trim_in_background();
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut in_use = self.cache.in_use.lock().unwrap();
        if let Some(entry) = in_use.get_mut(&self.repo) {
            match self.access {
                Access::Save => entry.saving = false,
                Access::ReadOnly => entry.readers = entry.readers.saturating_sub(1),
            }
            if entry.readers == 0 && !entry.saving {
                in_use.remove(&self.repo);
            }
        }
    }
}

/// The cache folder under ~/.relayrunner.
pub fn root(home: &Path) -> PathBuf {
    home.join("cache")
}

impl Cache {
    pub fn new(root: PathBuf, limits: Limits) -> Arc<Cache> {
        Arc::new(Cache {
            root,
            limits,
            in_use: Mutex::default(),
            trimming: AtomicBool::new(false),
        })
    }

    /// Makes the cache folder, keeps it out of Time Machine (caches come back from the network
    /// anyway), and finishes clears that stopped partway. Blocks, so `connect` runs it off the
    /// async threads before its first trim.
    pub fn set_up(&self) {
        let _ = std::fs::create_dir_all(&self.root);
        if cfg!(target_os = "macos") {
            let _ = std::process::Command::new("tmutil")
                .arg("addexclusion")
                .arg(&self.root)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
        for entry in read_dir(&self.root) {
            if entry.file_name().to_string_lossy().starts_with(CLEARING) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    /// Mounts `repo`'s cache for a job. It saves when `saves` and no other job is saving to it,
    /// and is read-only otherwise. None for a repo name that can't be a folder.
    pub fn lease(self: &Arc<Self>, repo: &str, saves: bool) -> Option<Lease> {
        let dir = repo_dir(&self.root, repo)?;
        std::fs::create_dir_all(&dir).ok()?;
        let mut in_use = self.in_use.lock().unwrap();
        let entry = in_use.entry(repo.to_string()).or_default();
        let access = if saves && !entry.saving {
            entry.saving = true;
            Access::Save
        } else {
            entry.readers += 1;
            Access::ReadOnly
        };
        drop(in_use);
        let _ = std::fs::write(used_file(&dir), b"");
        Some(Lease {
            cache: self.clone(),
            repo: repo.to_string(),
            dir,
            access,
        })
    }

    /// Trims on a blocking thread, unless a trim is already running.
    pub fn trim_in_background(self: &Arc<Self>) {
        if self.trimming.swap(true, Ordering::AcqRel) {
            return;
        }
        let cache = self.clone();
        tokio::task::spawn_blocking(move || {
            cache.trim();
            cache.trimming.store(false, Ordering::Release);
        });
    }

    /// Clears caches that went unused too long, are over their size limit, or don't fit in the
    /// total, least recently used first. Caches a job has mounted stay. Walks every cache.
    fn trim(&self) -> Vec<String> {
        let mut caches = list(&self.root);
        let max_age = self.limits.days * DAY_MS;
        let now = now_ms();
        caches.sort_by_key(|c| c.used_at);
        let mut total: u64 = caches.iter().map(|c| c.bytes).sum();
        let mut cleared = Vec::new();
        for cache in &caches {
            let stale = now.saturating_sub(cache.used_at) > max_age;
            let too_big = cache.bytes > self.limits.repo_gb * GB;
            let over_total = total > self.limits.total_gb * GB;
            if (stale || too_big || over_total) && self.clear_unless_in_use(&cache.repo) {
                total -= cache.bytes;
                cleared.push(cache.repo.clone());
            }
        }
        cleared
    }

    fn clear_unless_in_use(&self, repo: &str) -> bool {
        let in_use = self.in_use.lock().unwrap();
        if in_use.contains_key(repo) {
            return false;
        }
        // Moved aside while locked, so a job starting now gets an empty folder.
        let Some(aside) = set_aside(&self.root, repo) else {
            return false;
        };
        drop(in_use);
        let _ = std::fs::remove_dir_all(aside);
        true
    }
}

/// One repo's cache on disk, as `relayrunner cache --json` prints it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub repo: String,
    pub bytes: u64,
    /// When a job last mounted it, in ms since the epoch.
    pub used_at: u64,
}

/// `owner/name`'s folder, or None for a name GitHub wouldn't give a repo.
fn repo_dir(root: &Path, repo: &str) -> Option<PathBuf> {
    let (owner, name) = repo.split_once('/')?;
    let fine = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    (fine(owner) && fine(name)).then(|| root.join(owner).join(name))
}

/// The file whose time says when a cache was last mounted, beside its folder so jobs never see it.
fn used_file(dir: &Path) -> PathBuf {
    let mut name = dir.file_name().unwrap_or_default().to_os_string();
    name.push(".used");
    dir.with_file_name(name)
}

fn now_ms() -> u64 {
    ms(SystemTime::now())
}

fn ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Moves a repo's cache aside for deleting, or None when it has none.
fn set_aside(root: &Path, repo: &str) -> Option<PathBuf> {
    let dir = repo_dir(root, repo)?;
    let aside = root.join(format!("{CLEARING}{}", fastrand::u64(..)));
    std::fs::rename(&dir, &aside).ok()?;
    let _ = std::fs::remove_file(used_file(&dir));
    if let Some(owner) = dir.parent() {
        // Only goes when empty.
        let _ = std::fs::remove_dir(owner);
    }
    Some(aside)
}

/// Deletes a repo's cache. False when it has none.
fn clear(root: &Path, repo: &str) -> bool {
    set_aside(root, repo).map(std::fs::remove_dir_all).is_some()
}

/// Every repo with a cache, and its folder.
fn repos(root: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    for owner in read_dir(root).filter(is_dir) {
        let owner_name = owner.file_name().to_string_lossy().into_owned();
        if owner_name.starts_with(CLEARING) {
            continue;
        }
        for repo in read_dir(&owner.path()).filter(is_dir) {
            let name = format!("{owner_name}/{}", repo.file_name().to_string_lossy());
            out.push((name, repo.path()));
        }
    }
    out.sort();
    out
}

/// Every repo's cache, with its size and when it was last used.
pub fn list(root: &Path) -> Vec<Entry> {
    repos(root)
        .into_iter()
        .map(|(repo, dir)| Entry {
            repo,
            bytes: size(&dir),
            used_at: std::fs::metadata(used_file(&dir))
                .or_else(|_| std::fs::metadata(&dir))
                .and_then(|m| m.modified())
                .map(ms)
                .unwrap_or(0),
        })
        .collect()
}

fn read_dir(dir: &Path) -> impl Iterator<Item = std::fs::DirEntry> {
    std::fs::read_dir(dir).into_iter().flatten().flatten()
}

fn is_dir(entry: &std::fs::DirEntry) -> bool {
    entry.file_type().is_ok_and(|t| t.is_dir())
}

/// Bytes in a folder, without following links.
fn size(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in read_dir(&dir) {
            match entry.file_type() {
                Ok(t) if t.is_dir() => stack.push(entry.path()),
                Ok(t) if t.is_file() => total += entry.metadata().map(|m| m.len()).unwrap_or(0),
                _ => {}
            }
        }
    }
    total
}

/// `relayrunner cache`: lists caches, or clears one repo's or all of them.
pub fn command(home: &Path, args: &[String]) -> Result<(), crate::error::Error> {
    use crate::error::Error;
    let root = root(home);
    let json = args.iter().any(|a| a == "--json");
    let rest: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|a| *a != "--json")
        .collect();
    match rest.as_slice() {
        [] | ["list"] => {
            let caches = list(&root);
            if json {
                println!("{}", serde_json::json!({ "path": root, "caches": caches }));
            } else if caches.is_empty() {
                println!(
                    "No caches yet. Jobs in VMs save them to {}.",
                    root.display()
                );
            } else {
                let total: u64 = caches.iter().map(|c| c.bytes).sum();
                for c in &caches {
                    println!("{:<40} {}", c.repo, human(c.bytes));
                }
                println!("{:<40} {}", "Total", human(total));
            }
            Ok(())
        }
        ["clear"] => {
            let cleared = repos(&root)
                .iter()
                .filter(|(repo, _)| clear(&root, repo))
                .count();
            if !json {
                println!(
                    "Cleared {cleared} cache{}.",
                    if cleared == 1 { "" } else { "s" }
                );
            }
            Ok(())
        }
        ["clear", repo] => {
            if repo_dir(&root, repo).is_none() {
                return Err(Error::new(
                    "USAGE",
                    format!("{repo} isn't an owner/name repo."),
                ));
            }
            let cleared = clear(&root, repo);
            if !json {
                println!(
                    "{}",
                    if cleared {
                        format!("Cleared the cache for {repo}.")
                    } else {
                        format!("There's no cache for {repo}.")
                    }
                );
            }
            Ok(())
        }
        _ => Err(Error::new(
            "USAGE",
            "Use `relayrunner cache [--json]` or `relayrunner cache clear [OWNER/NAME]`.",
        )),
    }
}

fn human(bytes: u64) -> String {
    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else {
        format!("{} MB", bytes.div_ceil(1 << 20))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rr-cache-{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn names_folders_only_for_real_repos() {
        let root = Path::new("/c");
        assert_eq!(
            repo_dir(root, "acme/app"),
            Some(PathBuf::from("/c/acme/app"))
        );
        assert_eq!(
            repo_dir(root, "acme/my.app_2"),
            Some(PathBuf::from("/c/acme/my.app_2"))
        );
        for bad in [
            "acme", "acme/..", "../x", "acme/a/b", "acme/a,b", "/app", "acme/",
        ] {
            assert_eq!(repo_dir(root, bad), None, "{bad}");
        }
    }

    #[test]
    fn one_job_at_a_time_saves() {
        let cache = Cache::new(temp(), Limits::default());
        let first = cache.lease("acme/app", true).unwrap();
        let second = cache.lease("acme/app", true).unwrap();
        let reader = cache.lease("acme/app", false).unwrap();
        assert_eq!(first.access, Access::Save);
        assert_eq!(second.access, Access::ReadOnly);
        assert_eq!(reader.access, Access::ReadOnly);
        // Another repo saves on its own.
        assert_eq!(cache.lease("acme/web", true).unwrap().access, Access::Save);
        drop(first);
        assert_eq!(cache.lease("acme/app", true).unwrap().access, Access::Save);
    }

    #[test]
    fn clears_caches_over_their_limits_but_never_one_in_use() {
        let root = temp();
        let cache = Cache::new(
            root.clone(),
            Limits {
                repo_gb: 0,
                total_gb: 0,
                days: 7,
            },
        );
        let busy = cache.lease("acme/busy", true).unwrap();
        std::fs::write(busy.dir.join("f"), b"x").unwrap();
        let idle = cache.lease("acme/idle", true).unwrap();
        std::fs::write(idle.dir.join("f"), b"x").unwrap();
        drop(idle);
        assert_eq!(cache.trim(), vec!["acme/idle".to_string()]);
        let left: Vec<_> = list(&root).into_iter().map(|c| c.repo).collect();
        assert_eq!(left, vec!["acme/busy".to_string()]);
        drop(busy);
        assert_eq!(cache.trim(), vec!["acme/busy".to_string()]);
        assert!(list(&root).is_empty());
    }

    #[test]
    fn keeps_caches_within_limits() {
        let root = temp();
        let cache = Cache::new(root.clone(), Limits::default());
        let lease = cache.lease("acme/app", true).unwrap();
        std::fs::write(lease.dir.join("f"), b"hello").unwrap();
        drop(lease);
        assert!(cache.trim().is_empty());
        let caches = list(&root);
        assert_eq!(caches.len(), 1);
        assert_eq!(caches[0].bytes, 5);
    }

    #[test]
    fn finishes_a_partly_done_clear() {
        let root = temp();
        let cache = Cache::new(root.clone(), Limits::default());
        std::fs::create_dir_all(root.join(format!("{CLEARING}1/x"))).unwrap();
        assert!(repos(&root).is_empty());
        cache.set_up();
        assert!(!root.join(format!("{CLEARING}1")).exists());
    }

    #[test]
    fn clears_one_repo_or_all() {
        let home = temp();
        let cache = Cache::new(root(&home), Limits::default());
        drop(cache.lease("acme/app", true));
        drop(cache.lease("acme/web", true));
        command(&home, &["clear".into(), "acme/app".into()]).unwrap();
        assert_eq!(list(&root(&home)).len(), 1);
        command(&home, &["clear".into()]).unwrap();
        assert!(list(&root(&home)).is_empty());
        assert!(command(&home, &["clear".into(), "nope".into()]).is_err());
    }
}
