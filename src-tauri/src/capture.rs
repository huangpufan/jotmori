/// Opaque, process-local token captured before a user-initiated capture shows the editor.
#[derive(Debug)]
pub struct ForegroundSnapshot {
    pub(super) hwnd: Option<usize>,
    #[cfg(windows)]
    thread: u32,
    #[cfg(windows)]
    process: u32,
}

pub(super) fn should_restore_foreground(
    previous: Option<usize>,
    current: Option<usize>,
    own: Option<usize>,
) -> bool {
    previous.is_some() && (current.is_none() || current == previous || current == own)
}

#[cfg(any(windows, test))]
const MAX_CLIPBOARD_BYTES: usize = 8 * 1024 * 1024;
#[cfg(any(windows, test))]
const CLIPBOARD_TOO_LARGE: &str = "Clipboard text exceeds the 8 MiB limit.";

#[cfg(any(windows, test))]
fn retry_clipboard_open(
    mut open: impl FnMut() -> std::io::Result<()>,
    mut wait: impl FnMut(std::time::Duration),
) -> std::io::Result<()> {
    for _ in 1..5 {
        match open() {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                wait(std::time::Duration::from_millis(15));
            }
            result => return result,
        }
    }
    open()
}

#[cfg(windows)]
mod native {
    use super::ForegroundSnapshot;
    use std::{ffi::c_void, mem::size_of, ptr};

    type Handle = *mut c_void;

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> Handle;
        fn GetWindowThreadProcessId(hwnd: Handle, process: *mut u32) -> u32;
        fn IsWindow(hwnd: Handle) -> i32;
        fn SetForegroundWindow(hwnd: Handle) -> i32;
        fn OpenClipboard(owner: Handle) -> i32;
        fn GetClipboardSequenceNumber() -> u32;
        fn GetClipboardData(format: u32) -> Handle;
        fn CloseClipboard() -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalSize(memory: Handle) -> usize;
        fn GlobalLock(memory: Handle) -> *mut c_void;
        fn GlobalUnlock(memory: Handle) -> i32;
    }

    pub fn capture_foreground_window() -> ForegroundSnapshot {
        let hwnd = unsafe { GetForegroundWindow() };
        let mut process = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut process) };
        ForegroundSnapshot {
            hwnd: (!hwnd.is_null()).then_some(hwnd as usize),
            thread,
            process,
        }
    }

    pub fn restore_foreground_window(snapshot: &ForegroundSnapshot) {
        let Some(hwnd) = snapshot.hwnd else { return };
        let hwnd = hwnd as Handle;
        let mut process = 0;
        // HWNDs can be recycled while the scratchpad is open.
        unsafe {
            if snapshot.thread != 0
                && IsWindow(hwnd) != 0
                && GetWindowThreadProcessId(hwnd, &mut process) == snapshot.thread
                && process == snapshot.process
            {
                SetForegroundWindow(hwnd);
            }
        }
    }

    struct OpenClipboardGuard;
    impl Drop for OpenClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    struct LockedMemory(Handle);
    impl Drop for LockedMemory {
        fn drop(&mut self) {
            unsafe {
                GlobalUnlock(self.0);
            }
        }
    }

    pub fn clipboard_sequence() -> Option<u32> {
        Some(unsafe { GetClipboardSequenceNumber() })
    }

    /// Called only by an explicit capture action. The clipboard owns the returned HGLOBAL.
    pub fn read_clipboard_text_for_sequence(expected_seq: Option<u32>) -> Result<String, String> {
        const CF_UNICODETEXT: u32 = 13;
        super::retry_clipboard_open(
            || {
                if unsafe { OpenClipboard(ptr::null_mut()) } != 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            },
            std::thread::sleep,
        )
        .map_err(|e| format!("Could not open the clipboard: {e}"))?;
        let _clipboard = OpenClipboardGuard;
        // The open clipboard excludes other writers. Check before GetClipboardData,
        // which may itself advance the sequence when the owner renders delayed text.
        super::validate_sequence(expected_seq, clipboard_sequence())?;
        let memory = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if memory.is_null() {
            return Err("The clipboard contains no Unicode text.".into());
        }
        let bytes = unsafe { GlobalSize(memory) };
        if bytes > super::MAX_CLIPBOARD_BYTES {
            return Err(super::CLIPBOARD_TOO_LARGE.into());
        }
        if bytes < size_of::<u16>() {
            return Err("Invalid clipboard text size.".into());
        }
        let start = unsafe { GlobalLock(memory) }.cast::<u16>();
        if start.is_null() {
            return Err("Could not lock the clipboard text.".into());
        }
        let _lock = LockedMemory(memory);
        // GlobalSize may include allocator padding beyond the required UTF-16 terminator.
        unsafe { super::decode_clipboard_text(start, bytes / size_of::<u16>()) }
    }
}

/// The caller holds the clipboard lock and supplies the allocation size in UTF-16 units.
#[cfg(any(windows, test))]
unsafe fn decode_clipboard_text(start: *const u16, units: usize) -> Result<String, String> {
    if units > MAX_CLIPBOARD_BYTES / std::mem::size_of::<u16>() {
        return Err(CLIPBOARD_TOO_LARGE.into());
    }
    let length = (0..units)
        .find(|&i| unsafe { *start.add(i) == 0 })
        .ok_or("Clipboard text has no terminator.")?;
    if length == 0 {
        return Err("The clipboard text is empty.".into());
    }
    Ok(String::from_utf16_lossy(unsafe {
        std::slice::from_raw_parts(start, length)
    }))
}

#[cfg(windows)]
pub use native::{
    capture_foreground_window, clipboard_sequence, read_clipboard_text_for_sequence,
    restore_foreground_window,
};

#[cfg(any(windows, test))]
fn validate_sequence(expected: Option<u32>, observed: Option<u32>) -> Result<(), String> {
    if expected.is_some() && (expected != observed || expected == Some(0)) {
        return Err("Clipboard changed or is unavailable. Capture again.".into());
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn clipboard_sequence() -> Option<u32> {
    None
}

#[cfg(not(windows))]
pub fn capture_foreground_window() -> ForegroundSnapshot {
    ForegroundSnapshot { hwnd: None }
}

#[cfg(not(windows))]
pub fn restore_foreground_window(_snapshot: &ForegroundSnapshot) {}

#[cfg(not(windows))]
pub fn read_clipboard_text_for_sequence(_expected_seq: Option<u32>) -> Result<String, String> {
    Err("Clipboard capture is supported on Windows only.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gesture_sequence_must_still_own_the_open_clipboard() {
        assert!(validate_sequence(Some(42), Some(42)).is_ok());
        assert!(validate_sequence(Some(42), Some(43)).is_err());
        assert!(validate_sequence(Some(42), None).is_err());
        assert!(validate_sequence(Some(0), Some(0)).is_err());
        assert!(validate_sequence(None, Some(43)).is_ok());
    }

    #[test]
    fn bounded_utf16_stops_at_nul_and_replaces_unpaired_surrogates() {
        let mut units: Vec<_> = "文🙂\r\n".encode_utf16().collect();
        units.extend([0xd800, 0, 1234]);
        assert_eq!(
            unsafe { decode_clipboard_text(units.as_ptr(), units.len()) }.unwrap(),
            "文🙂\r\n�"
        );
        assert!(unsafe { decode_clipboard_text(units.as_ptr(), 2) }.is_err());
        let empty = [0u16];
        assert!(unsafe { decode_clipboard_text(empty.as_ptr(), 1) }.is_err());
    }

    #[test]
    fn caps_clipboard_allocation_before_decoding_even_with_an_early_nul() {
        let mut units = vec![0u16; MAX_CLIPBOARD_BYTES / 2 + 1];
        units[0] = b'x' as u16;
        assert_eq!(
            unsafe { decode_clipboard_text(units.as_ptr(), units.len() - 1) }.unwrap(),
            "x"
        );
        assert!(
            unsafe { decode_clipboard_text(units.as_ptr(), units.len()) }
                .unwrap_err()
                .contains("8 MiB")
        );
    }

    #[test]
    fn clipboard_open_retries_only_contention_and_stops_on_success_or_budget() {
        use std::io::{Error, ErrorKind};
        for (succeeds, kind, attempts, waits) in [
            (1, ErrorKind::PermissionDenied, 1, 0),
            (3, ErrorKind::PermissionDenied, 3, 2),
            (6, ErrorKind::PermissionDenied, 5, 4),
            (3, ErrorKind::InvalidInput, 1, 0),
        ] {
            let mut called = 0;
            let mut pauses = Vec::new();
            let result = retry_clipboard_open(
                || {
                    called += 1;
                    if called == succeeds {
                        Ok(())
                    } else {
                        Err(Error::from(kind))
                    }
                },
                |delay| pauses.push(delay),
            );
            assert_eq!(called, attempts);
            assert_eq!(pauses, vec![std::time::Duration::from_millis(15); waits]);
            assert_eq!(result.is_ok(), called == succeeds);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn unsupported_capture_is_explicit() {
        assert!(read_clipboard_text_for_sequence(None)
            .unwrap_err()
            .contains("Windows"));
        restore_foreground_window(&capture_foreground_window());
    }
}
