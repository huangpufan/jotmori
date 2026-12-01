#[cfg(any(windows, test))]
use std::mem::size_of;

#[cfg(any(windows, test))]
const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
#[cfg(any(windows, test))]
const FORCE_DISABLE_TRANSITIONS: i32 = 1;
#[cfg(any(windows, test))]
const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
#[cfg(any(windows, test))]
const DWMWCP_ROUND: u32 = 2;

#[cfg(any(windows, test))]
#[repr(C)]
struct Margins {
    left: i32,
    right: i32,
    top: i32,
    bottom: i32,
}

#[cfg(any(windows, test))]
const SHADOW_FRAME: Margins = Margins {
    left: 0,
    right: 0,
    top: 0,
    bottom: 1,
};

#[cfg(any(windows, test))]
const fn colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

#[cfg(windows)]
use std::ffi::c_void;

#[cfg(windows)]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut c_void,
        attribute: u32,
        value: *const c_void,
        size: u32,
    ) -> i32;
    fn DwmExtendFrameIntoClientArea(hwnd: *mut c_void, margins: *const Margins) -> i32;
}

#[cfg(windows)]
pub fn apply_theme_chrome(window: &tauri::WebviewWindow, dark: bool) {
    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_BORDER_COLOR: u32 = 34;
    if let Ok(hwnd) = window.hwnd() {
        let immersive = i32::from(dark);
        let border = if dark {
            colorref(0x2d, 0x32, 0x3b)
        } else {
            colorref(0xd8, 0xde, 0xe9)
        };
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&immersive as *const i32).cast(),
                size_of::<i32>() as u32,
            );
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_BORDER_COLOR,
                (&border as *const u32).cast(),
                size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn apply_theme_chrome(_window: &tauri::WebviewWindow, _dark: bool) {}

#[cfg(windows)]
pub fn apply_window_style(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        // DWM copies both inputs. Unsupported attributes on older systems are advisory.
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&FORCE_DISABLE_TRANSITIONS as *const i32).cast(),
                size_of::<i32>() as u32,
            );
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&DWMWCP_ROUND as *const u32).cast(),
                size_of::<u32>() as u32,
            );
            DwmExtendFrameIntoClientArea(hwnd.0, &SHADOW_FRAME);
        }
    }
}

#[cfg(not(windows))]
pub fn apply_window_style(_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_rgb_as_windows_colorref() {
        assert_eq!(colorref(0xff, 0, 0), 0x000000ff);
        assert_eq!(colorref(0x2d, 0x32, 0x3b), 0x003b322d);
        assert_eq!(colorref(0xd8, 0xde, 0xe9), 0x00e9ded8);
    }

    #[test]
    fn validate_dwm_constants() {
        assert_eq!(
            (DWMWA_TRANSITIONS_FORCEDISABLED, FORCE_DISABLE_TRANSITIONS),
            (3, 1)
        );
        assert_eq!((DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND), (33, 2));
        assert_eq!(size_of::<Margins>(), 4 * size_of::<i32>());
        assert_eq!(
            [
                SHADOW_FRAME.left,
                SHADOW_FRAME.right,
                SHADOW_FRAME.top,
                SHADOW_FRAME.bottom
            ],
            [0, 0, 0, 1]
        );
    }
}
