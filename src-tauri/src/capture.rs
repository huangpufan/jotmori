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

    /// Called only by an explicit capture action. The clipboard owns the returned HGLOBAL.
    pub fn read_clipboard_text() -> Result<String, String> {
        const CF_UNICODETEXT: u32 = 13;
        if unsafe { OpenClipboard(ptr::null_mut()) } == 0 {
            return Err("Could not open the clipboard.".into());
        }
        let _clipboard = OpenClipboardGuard;
        let memory = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if memory.is_null() {
            return Err("The clipboard contains no Unicode text.".into());
        }
        let bytes = unsafe { GlobalSize(memory) };
        if bytes < size_of::<u16>() || bytes > isize::MAX as usize {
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
    let length = (0..units)
        .find(|&i| unsafe { *start.add(i) == 0 })
        .ok_or("Clipboard text has no terminator.")?;
    if length == 0 {
        return Err("The clipboard text is empty.".into());
    }
    let text = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(start, length) });
    Ok(text.replace("\r\n", "\n"))
}

#[cfg(windows)]
pub use native::{capture_foreground_window, read_clipboard_text, restore_foreground_window};

#[cfg(not(windows))]
pub fn capture_foreground_window() -> ForegroundSnapshot {
    ForegroundSnapshot { hwnd: None }
}

#[cfg(not(windows))]
pub fn restore_foreground_window(_snapshot: &ForegroundSnapshot) {}

#[cfg(not(windows))]
pub fn read_clipboard_text() -> Result<String, String> {
    Err("Clipboard capture is supported on Windows only.".into())
}

/// Preserve the existing note byte-for-byte. Only the new excerpt has its edges trimmed.
#[allow(dead_code)]
pub fn format_scratchpad_append(existing: &str, clipped: &str, _timestamp_label: &str) -> String {
    let clipped = clipped.trim();
    if clipped.is_empty() {
        return existing.to_owned();
    }
    let separator =
        if existing.is_empty() || existing.ends_with("\n\n") || existing.ends_with("\n\r\n") {
            ""
        } else if existing.ends_with('\n') {
            "\n"
        } else {
            "\n\n"
        };
    format!("{existing}{separator}{}", clipped.replace("\r\n", "\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_utf16_stops_at_nul_and_replaces_unpaired_surrogates() {
        let mut units: Vec<_> = "文🙂\r\n".encode_utf16().collect();
        units.extend([0xd800, 0, 1234]);
        assert_eq!(
            unsafe { decode_clipboard_text(units.as_ptr(), units.len()) }.unwrap(),
            "文🙂\n�"
        );
        assert!(unsafe { decode_clipboard_text(units.as_ptr(), 2) }.is_err());
        let empty = [0u16];
        assert!(unsafe { decode_clipboard_text(empty.as_ptr(), 1) }.is_err());
    }

    #[test]
    fn empty_scratchpad_starts_with_trimmed_excerpt() {
        assert_eq!(
            format_scratchpad_append("", "  first \r\n", "12:00"),
            "first"
        );
    }

    #[test]
    fn append_preserves_existing_text_and_completes_separator() {
        for old in ["old  ", "old  \n", "old  \n\n"] {
            assert_eq!(format_scratchpad_append(old, "new", ""), "old  \n\nnew");
        }
        assert_eq!(
            format_scratchpad_append("old\n\n\n", "new", ""),
            "old\n\n\nnew"
        );
        assert_eq!(
            format_scratchpad_append("old\r\n\r\n", "new", ""),
            "old\r\n\r\nnew"
        );
    }

    #[test]
    fn normalizes_excerpt_crlf_and_preserves_internal_spacing_and_unicode() {
        assert_eq!(
            format_scratchpad_append("草稿", "  中文\r\n  🙂🧑‍💻  ", ""),
            "草稿\n\n中文\n  🙂🧑‍💻"
        );
    }

    #[test]
    fn whitespace_only_clipboard_leaves_note_intact() {
        for old in ["", "草稿  \r\n"] {
            assert_eq!(
                format_scratchpad_append(old, "\u{3000}\t\r\n ", "today"),
                old
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn unsupported_capture_is_explicit() {
        assert!(read_clipboard_text().unwrap_err().contains("Windows"));
        restore_foreground_window(&capture_foreground_window());
    }
}
