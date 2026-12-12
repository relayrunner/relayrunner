//! The Windows side of what the rest of the CLI reads from libc on macOS and Linux.

use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE, SYSTEMTIME};
use windows_sys::Win32::Storage::FileSystem::{
    GetCompressedFileSizeW, GetDiskFreeSpaceExW, INVALID_FILE_SIZE,
};
use windows_sys::Win32::System::Console::{
    CONSOLE_SCREEN_BUFFER_INFO, CTRL_C_EVENT, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT,
    ENABLE_PROCESSED_INPUT, GenerateConsoleCtrlEvent, GetConsoleMode, GetConsoleScreenBufferInfo,
    GetStdHandle, INPUT_RECORD, KEY_EVENT, ReadConsoleInputW, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    SetConsoleMode,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, WaitForSingleObject,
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
