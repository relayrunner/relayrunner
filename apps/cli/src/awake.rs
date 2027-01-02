//! Keeps the machine from going to sleep by itself while a job runs. Only macOS for now.

/// Holds off idle sleep until it's dropped. The screen can still turn off, and closing the lid,
/// choosing Sleep or a low battery still puts the Mac to sleep. macOS also lets go of it when this
/// process ends, however it ends, so a crash can't leave the Mac awake.
pub struct Awake {
    #[cfg(target_os = "macos")]
    assertion: Option<u32>,
}

/// One per running job. A job runs either way, so a refusal by macOS is ignored.
pub fn hold() -> Awake {
    Awake {
        #[cfg(target_os = "macos")]
        assertion: mac::create(),
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(id) = self.assertion {
            mac::release(id);
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{CStr, c_char, c_void};

    type CFStringRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const LEVEL_ON: u32 = 255;
    /// The same kind of assertion as `caffeinate -i`.
    const KIND: &CStr = c"PreventUserIdleSystemSleep";
    /// What `pmset -g assertions` shows.
    const NAME: &CStr = c"RelayRunner is running a job";

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            text: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFRelease(object: *const c_void);
    }

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPMAssertionCreateWithName(
            kind: CFStringRef,
            level: u32,
            name: CFStringRef,
            id: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
    }

    pub fn create() -> Option<u32> {
        let mut id = 0;
        // SAFETY: both strings are NUL-terminated constants, so creating them can't fail short of
        // running out of memory, which is checked. Each is released once, after its last use.
        unsafe {
            let kind = CFStringCreateWithCString(std::ptr::null(), KIND.as_ptr(), UTF8);
            let name = CFStringCreateWithCString(std::ptr::null(), NAME.as_ptr(), UTF8);
            let created = !kind.is_null()
                && !name.is_null()
                && IOPMAssertionCreateWithName(kind, LEVEL_ON, name, &mut id) == 0;
            for string in [kind, name] {
                if !string.is_null() {
                    CFRelease(string);
                }
            }
            created.then_some(id)
        }
    }

    pub fn release(id: u32) {
        // SAFETY: `id` came from `create`, and its one owner releases it once.
        unsafe {
            IOPMAssertionRelease(id);
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// Whether macOS lists an assertion of this process.
    fn listed() -> bool {
        let output = std::process::Command::new("pmset")
            .args(["-g", "assertions"])
            .output()
            .unwrap();
        let pid = format!("pid {}(", std::process::id());
        String::from_utf8_lossy(&output.stdout).lines().any(|line| {
            line.contains(&pid)
                && line.contains("PreventUserIdleSystemSleep")
                && line.contains("RelayRunner is running a job")
        })
    }

    #[test]
    fn holds_off_sleep_until_the_last_job_ends() {
        let first = super::hold();
        let second = super::hold();
        assert!(listed());
        drop(first);
        assert!(listed());
        drop(second);
        assert!(!listed());
    }
}
