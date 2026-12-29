//! The Windows side of what the rest of the CLI reads from libc on macOS and Linux.

use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::Foundation::{
    CloseHandle, FILETIME, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, LocalFree, STILL_ACTIVE,
    SYSTEMTIME,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, GetCompressedFileSizeW, GetDiskFreeSpaceExW,
    INVALID_FILE_SIZE,
};
use windows_sys::Win32::System::Console::{
    CONSOLE_SCREEN_BUFFER_INFO, CTRL_C_EVENT, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT,
    ENABLE_PROCESSED_INPUT, GenerateConsoleCtrlEvent, GetConsoleMode, GetConsoleScreenBufferInfo,
    GetStdHandle, INPUT_RECORD, KEY_EVENT, ReadConsoleInputW, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    SetConsoleMode,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION, WaitForSingleObject,
};
use windows_sys::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};

fn wide(path: &std::path::Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain([0]).collect()
}

/// Free and total bytes on the disk that holds `path`, for the current user.
pub fn disk_space(path: &std::path::Path) -> Option<(u64, u64)> {
    let path = wide(path);
    let (mut free, mut total) = (0u64, 0u64);
    // SAFETY: `path` is NUL-terminated and the out pointers are valid u64s.
    let ok =
        unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, &mut total, std::ptr::null_mut()) };
    (ok != 0).then_some((free, total))
}

/// Bytes a file takes on disk, which for a sparse or compressed file is less than its length;
/// 0 when it isn't there.
pub fn allocated(path: &std::path::Path) -> u64 {
    let path = wide(path);
    let mut high = 0u32;
    // SAFETY: `path` is NUL-terminated and `high` is a valid u32.
    let low = unsafe { GetCompressedFileSizeW(path.as_ptr(), &mut high) };
    // INVALID_FILE_SIZE is also a valid low half, so the error decides.
    if low == INVALID_FILE_SIZE && std::io::Error::last_os_error().raw_os_error() != Some(0) {
        return 0;
    }
    (u64::from(high) << 32) | u64::from(low)
}

/// The current user's SID as text, such as `S-1-5-21-…-1001`.
fn user_sid() -> std::io::Result<String> {
    use std::io::Error;
    // SAFETY: the token is closed once read. `buffer` is as long as Windows asked for and aligned
    // for TOKEN_USER, whose SID points into it. The text is NUL-terminated and freed once copied.
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(Error::last_os_error());
        }
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
        let read = GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), len, &mut len);
        let failed = Error::last_os_error();
        CloseHandle(token);
        if read == 0 {
            return Err(failed);
        }
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        let mut text: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
            return Err(Error::last_os_error());
        }
        let len = (0..).take_while(|&i| *text.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
        LocalFree(text.cast());
        Ok(sid)
    }
}

/// A security descriptor that Windows allocated, freed on drop.
struct Private(PSECURITY_DESCRIPTOR);

impl Private {
    /// Full access for the user, Windows itself and administrators, as in the user's profile,
    /// and nothing inherited from the parent folder. `inherit` hands it down to what a folder
    /// comes to hold.
    fn new(inherit: bool) -> std::io::Result<Self> {
        let flags = if inherit { "OICI" } else { "" };
        let sddl = ["SY", "BA", &user_sid()?]
            .iter()
            .fold("D:P".to_string(), |acl, who| {
                format!("{acl}(A;{flags};FA;;;{who})")
            });
        let sddl: Vec<u16> = sddl.encode_utf16().chain([0]).collect();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `sddl` is NUL-terminated and the out pointer is valid.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Self(descriptor))
    }

    /// Only valid while `self` is.
    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        }
    }
}

impl Drop for Private {
    fn drop(&mut self) {
        // SAFETY: Windows allocated it for us, and nothing else frees it.
        unsafe {
            LocalFree(self.0);
        }
    }
}

/// Creates `dir` and its parents, each open only to the user. One that exists stays as it is.
pub fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    if dir.as_os_str().is_empty() || dir.is_dir() {
        return Ok(());
    }
    if let Some(parent) = dir.parent() {
        create_private_dir(parent)?;
    }
    let private = Private::new(true)?;
    let path = wide(dir);
    // SAFETY: `path` is NUL-terminated, and `private` outlives the call.
    if unsafe { CreateDirectoryW(path.as_ptr(), &private.attributes()) } == 0 {
        let error = std::io::Error::last_os_error();
        // Another relayrunner may have made it first.
        if !dir.is_dir() {
            return Err(error);
        }
    }
    Ok(())
}

/// Opens a new file at `path` for writing, open only to the user from the start, in place of one
/// that's there: Windows would keep an existing file's ACL.
pub fn create_private_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::io::FromRawHandle;
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let private = Private::new(false)?;
    let path = wide(path);
    // SAFETY: `path` is NUL-terminated, `private` outlives the call, and the file takes over the
    // handle once it's checked.
    unsafe {
        let handle = CreateFileW(
            path.as_ptr(),
            GENERIC_WRITE,
            // As std opens files, so this one can be renamed while it's open.
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &private.attributes(),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(std::fs::File::from_raw_handle(handle))
    }
}

/// Total physical memory in bytes, or 0.
pub fn total_memory() -> u64 {
    // SAFETY: GlobalMemoryStatusEx fills the struct once dwLength is set.
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) != 0 {
            status.ullTotalPhys
        } else {
            0
        }
    }
}

/// Whether a process with this id is still running.
pub fn process_alive(pid: u32) -> bool {
    // SAFETY: the handle is checked and closed; GetExitCodeProcess writes one u32.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let alive = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(handle);
        alive
    }
}

/// A Unix time in seconds as local (year, month, day, hour, minute, second).
pub fn local_time(secs: i64) -> Option<(u16, u16, u16, u16, u16, u16)> {
    // 100 ns intervals since 1601-01-01.
    let ticks = (secs + 11_644_473_600).checked_mul(10_000_000)? as u64;
    let file = FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    };
    // SAFETY: both calls only read and write the structs we pass.
    unsafe {
        let mut utc: SYSTEMTIME = std::mem::zeroed();
        let mut local: SYSTEMTIME = std::mem::zeroed();
        (FileTimeToSystemTime(&file, &mut utc) != 0
            && SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) != 0)
            .then_some((
                local.wYear,
                local.wMonth,
                local.wDay,
                local.wHour,
                local.wMinute,
                local.wSecond,
            ))
    }
}

/// The console's input mode before `raw_mode` changed it, to put back.
pub struct ConsoleMode(u32);

/// Keys one at a time, unechoed, with Ctrl-C as a key: the console without line input, echo
/// or Ctrl-C processing. None when stdin isn't a console.
pub fn raw_mode() -> Option<ConsoleMode> {
    // SAFETY: GetConsoleMode writes one u32; SetConsoleMode only reads its arguments.
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        let mut was = 0u32;
        if GetConsoleMode(input, &mut was) == 0 {
            return None;
        }
        let raw = was & !(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT);
        (SetConsoleMode(input, raw) != 0).then_some(ConsoleMode(was))
    }
}

impl Drop for ConsoleMode {
    fn drop(&mut self) {
        // SAFETY: as above.
        unsafe {
            SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), self.0);
        }
    }
}

/// Ctrl-C to every process on this console, as pressing it would send.
pub fn interrupt_console() {
    // SAFETY: no pointers; group 0 is the whole console.
    unsafe {
        GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
    }
}

/// The console's width in columns, or None when stdout isn't a console.
pub fn console_width() -> Option<usize> {
    // SAFETY: the call fills the zeroed struct.
    unsafe {
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = std::mem::zeroed();
        if GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut info) == 0 {
            return None;
        }
        let width = i32::from(info.srWindow.Right) - i32::from(info.srWindow.Left) + 1;
        (width > 0).then_some(width as usize)
    }
}

/// The next ASCII key pressed on the console within `timeout_ms`, None when there was none,
/// or Err when the console can't be read. Other input (mouse, focus, key releases) is dropped.
pub fn read_key(timeout_ms: u32) -> Result<Option<u8>, ()> {
    // SAFETY: WaitForSingleObject takes the handle as is; ReadConsoleInputW fills one record.
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        if WaitForSingleObject(input, timeout_ms) != WAIT_OBJECT_0 {
            return Ok(None);
        }
        let mut record: INPUT_RECORD = std::mem::zeroed();
        let mut read = 0u32;
        if ReadConsoleInputW(input, &mut record, 1, &mut read) == 0 || read != 1 {
            return Err(());
        }
        if u32::from(record.EventType) != KEY_EVENT {
            return Ok(None);
        }
        let key = record.Event.KeyEvent;
        let char = key.uChar.UnicodeChar;
        Ok((key.bKeyDown != 0 && char != 0 && char < 0x80).then_some(char as u8))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::DACL_SECURITY_INFORMATION;

    /// Who may do what, in Windows' text form.
    fn text(descriptor: PSECURITY_DESCRIPTOR) -> String {
        let (mut text, mut len) = (std::ptr::null_mut(), 0u32);
        // SAFETY: the out pointers are valid, and the text is freed once copied.
        unsafe {
            assert_ne!(
                ConvertSecurityDescriptorToStringSecurityDescriptorW(
                    descriptor,
                    SDDL_REVISION_1,
                    DACL_SECURITY_INFORMATION,
                    &mut text,
                    &mut len,
                ),
                0
            );
            let acl = String::from_utf16_lossy(std::slice::from_raw_parts(text, len as usize));
            LocalFree(text.cast());
            acl.trim_end_matches('\0').to_string()
        }
    }

    fn acl(path: &std::path::Path) -> String {
        let path = wide(path);
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `path` is NUL-terminated and the out pointer is valid.
        let failed = unsafe {
            GetNamedSecurityInfoW(
                path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        assert_eq!(failed, 0);
        text(Private(descriptor).0)
    }

    #[test]
    fn private_files_and_folders_are_open_only_to_the_user() {
        let root = std::env::temp_dir().join(format!("rr-private-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("home");
        create_private_dir(&dir).unwrap();
        create_private_dir(&dir).unwrap();
        let file = dir.join("machine.json");
        std::fs::write(&file, "a longer file with an ACL it inherited").unwrap();
        create_private_file(&file)
            .unwrap()
            .write_all(b"token")
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "token");

        // D:P is a list that takes nothing from the parent folder.
        let folder = text(Private::new(true).unwrap().0);
        assert!(folder.starts_with("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;"));
        assert_eq!(folder.matches('(').count(), 3, "{folder}");
        assert_eq!(acl(&root), folder);
        assert_eq!(acl(&dir), folder);
        assert_eq!(acl(&file), text(Private::new(false).unwrap().0));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
