//! Small reads of this machine: a command's output, a file, CPU count, memory and disk.

use std::time::Duration;

/// A command's trimmed stdout, or None when it fails, isn't there, or takes over 3 seconds.
pub async fn run(command: &str, args: &[&str]) -> Option<String> {
    run_within(command, args, Duration::from_secs(3)).await
}

/// `run` with its own time limit, for commands slow to start, such as PowerShell.
pub async fn run_within(command: &str, args: &[&str], limit: Duration) -> Option<String> {
    let output = tokio::process::Command::new(command)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(limit, output).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

/// A file as trimmed text, without the NUL device-tree strings end in.
pub fn read(path: &str) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?.replace('\0', "");
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// True inside Windows Subsystem for Linux, whose kernel release names Microsoft, such as
/// `5.15.167.4-microsoft-standard-WSL2`.
pub fn is_wsl() -> bool {
    is_wsl_kernel(read("/proc/sys/kernel/osrelease").as_deref())
}

fn is_wsl_kernel(release: Option<&str>) -> bool {
    release.is_some_and(|r| r.to_lowercase().contains("microsoft"))
}

pub fn cpu_count() -> u32 {
    std::thread::available_parallelism().map_or(1, |n| n.get() as u32)
}

/// Total memory in bytes.
/// Read once: it doesn't change while `connect` runs.
pub async fn total_memory() -> u64 {
    static TOTAL: tokio::sync::OnceCell<u64> = tokio::sync::OnceCell::const_new();
    *TOTAL
        .get_or_init(|| async {
            if cfg!(windows) {
                total_memory_windows()
            } else if cfg!(target_os = "macos") {
                run("sysctl", &["-n", "hw.memsize"])
                    .await
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0)
            } else {
                read("/proc/meminfo")
                    .and_then(|text| {
                        let line = text.lines().find(|l| l.starts_with("MemTotal:"))?;
                        line.split_whitespace().nth(1)?.parse::<u64>().ok()
                    })
                    .map_or(0, |kb| kb * 1024)
            }
        })
        .await
}

#[cfg(windows)]
fn total_memory_windows() -> u64 {
    crate::win::total_memory()
}

#[cfg(not(windows))]
fn total_memory_windows() -> u64 {
    0
}

/// The user's home: HOME, or USERPROFILE on Windows.
pub fn home() -> std::path::PathBuf {
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty());
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE"));
    std::path::PathBuf::from(home.unwrap_or_default())
}

/// Creates `dir` and its parents, private to the user: 0700 on macOS and Linux, and on Windows
/// an ACL of their own, since only folders in the user's profile inherit a private one. One that
/// already exists stays as it is.
pub fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    return crate::win::create_private_dir(dir);
    #[cfg(unix)]
    {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(dir)
    }
}

/// Opens `path` for writing, created or emptied, private to the user: 0600 on macOS and Linux,
/// and an ACL of its own on Windows.
pub fn create_private_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    #[cfg(windows)]
    return crate::win::create_private_file(path);
    #[cfg(unix)]
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(path)
    }
}

/// Sets Unix permission bits. Windows has none: `create_private_file` sets its ACL.
pub fn set_mode(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// Whether `path` is a file this user can run: any executable bit on macOS and Linux, any
/// file on Windows (where the extension decides).
pub fn is_executable(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

/// A Unix time in seconds as local (year, month, day, hour, minute, second).
#[cfg(unix)]
pub fn local_time(secs: i64) -> Option<(u16, u16, u16, u16, u16, u16)> {
    // libc marks time_t deprecated on musl while it widens it; the cast is right either way.
    #[allow(deprecated)]
    let t = secs as libc::time_t;
    // SAFETY: localtime_r writes only into the struct we pass.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        (!libc::localtime_r(&t, &mut tm).is_null()).then_some(tm)
    }?;
    let part = |n: libc::c_int| u16::try_from(n).ok();
    Some((
        part(tm.tm_year + 1900)?,
        part(tm.tm_mon + 1)?,
        part(tm.tm_mday)?,
        part(tm.tm_hour)?,
        part(tm.tm_min)?,
        part(tm.tm_sec)?,
    ))
}

#[cfg(windows)]
pub fn local_time(secs: i64) -> Option<(u16, u16, u16, u16, u16, u16)> {
    crate::win::local_time(secs)
}

/// Seconds since 1970.
pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Runs blocking work off the async runtime.
pub async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, crate::error::Error> + Send + 'static,
) -> Result<T, crate::error::Error> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| crate::error::Error::new("INTERNAL", e.to_string()))?
}

/// Free and total space, in MB, on the disk that holds `path`, or None when it can't be read.
#[cfg(windows)]
pub fn disk_space(path: &std::path::Path) -> Option<(u64, u64)> {
    let (free, total) = crate::win::disk_space(path)?;
    Some((free / (1024 * 1024), total / (1024 * 1024)))
}

/// Free and total space, in MB, on the disk that holds `path`, or None when it can't be read.
#[cfg(unix)]
pub fn disk_space(path: &std::path::Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs only writes into the zeroed struct we pass, and `path` is NUL-terminated.
    let stat = unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(path.as_ptr(), &mut stat) == 0).then_some(stat)
    }?;
    let block = stat.f_frsize as u64;
    let mb = |blocks: u64| blocks.saturating_mul(block) / (1024 * 1024);
    // f_bavail, not f_bfree: what a job (not root) can still write.
    Some((mb(stat.f_bavail as u64), mb(stat.f_blocks as u64)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_disk_a_path_is_on() {
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        let (free, total) = super::disk_space(std::path::Path::new(root)).unwrap();
        assert!(total > 0 && free <= total);
        assert!(super::disk_space(std::path::Path::new("/no/such/path")).is_none());
    }
}
