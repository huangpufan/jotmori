use tauri::Url;

/// Return the parsed HTTP(S) destination that may be passed to the OS.
pub fn validate_http_url(raw: &str) -> Result<String, String> {
    let invalid = "Expected an absolute HTTP or HTTPS URL with a host.";
    let (scheme, rest) = raw.split_once("://").ok_or(invalid)?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || rest.is_empty()
        || rest.starts_with(['/', '?', '#'])
    {
        return Err(invalid.into());
    }
    if raw.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(
                c,
                '\\' | '"'
                    | '\''
                    | '<'
                    | '>'
                    | '|'
                    | '^'
                    | ';'
                    | '$'
                    | '('
                    | ')'
                    | '{'
                    | '}'
                    | '`'
                    | '!'
            )
    }) {
        return Err("Unsafe character in URL.".into());
    }
    // Ampersands are common between query parameters. Require them to have that shape.
    let (before_fragment, fragment) = raw.split_once('#').unwrap_or((raw, ""));
    let (base, query) = before_fragment
        .split_once('?')
        .unwrap_or((before_fragment, ""));
    if base.contains('&')
        || fragment.contains('&')
        || (query.contains('&')
            && !query
                .split('&')
                .all(|part| part.split_once('=').is_some_and(|(key, _)| !key.is_empty())))
    {
        return Err("Invalid query separator in URL.".into());
    }
    for (i, byte) in raw.bytes().enumerate() {
        if byte == b'%' {
            let octet = raw
                .get(i + 1..i + 3)
                .filter(|pair| pair.bytes().all(|b| b.is_ascii_hexdigit()))
                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
                .ok_or("Invalid percent escape in URL.")?;
            if octet.is_ascii_control() {
                return Err("Encoded control character in URL.".into());
            }
        }
    }

    let url = Url::parse(raw).map_err(|_| invalid)?;
    // The URL parser decodes escapes and converts international hostnames to ASCII.
    // Check that canonical host too, before handing it to ShellExecuteW.
    if !url.host_str().is_some_and(|host| {
        host.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._:[]".contains(&b))
    }) {
        return Err(invalid.into());
    }
    Ok(url.into())
}

pub fn open_http_url(raw: &str) -> Result<(), String> {
    let url = validate_http_url(raw)?;
    open_validated(&url)
}

#[cfg(windows)]
fn open_validated(url: &str) -> Result<(), String> {
    use std::{ffi::c_void, ptr};
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut c_void;
    }
    const OPEN: [u16; 5] = [b'o' as u16, b'p' as u16, b'e' as u16, b'n' as u16, 0];
    const SW_SHOWNORMAL: i32 = 1;
    let target: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            OPEN.as_ptr(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 {
        Ok(())
    } else {
        Err(format!(
            "Windows could not open the URL (ShellExecuteW {result})."
        ))
    }
}

#[cfg(not(windows))]
fn open_validated(_url: &str) -> Result<(), String> {
    Err("Opening external URLs is supported on Windows only.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_http_and_https_destinations() {
        for url in [
            "https://example.com/a?b=1#c",
            "http://[::1]:8042/a%20b",
            "https://example.com/search?q=a&lang=zh",
        ] {
            assert_eq!(validate_http_url(url).unwrap(), url);
        }
        assert_eq!(
            validate_http_url("HTTPS://EXAMPLE.COM").unwrap(),
            "https://example.com/"
        );
    }

    #[test]
    fn rejects_non_web_destinations_and_missing_hosts() {
        for url in [
            r"\\127.0.0.1\c$",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,...",
            "vbscript:msgbox(1)",
            "ms-msdt:/id",
            "cmd:calc",
            "/relative",
            "//example.com",
            "https://",
            "https:///example.com",
            "http://?x",
            "http://:80",
            "http://bad.example:65536",
            "https://evil%26calc.example",
            "https://[::",
        ] {
            assert!(validate_http_url(url).is_err(), "{url:?}");
        }
    }

    #[test]
    fn rejects_controls_shell_syntax_and_parser_repairs() {
        for suffix in [
            "\ncalc.exe",
            "\r",
            "\0",
            "\t",
            "\\evil",
            " | calc",
            "|calc",
            "&calc",
            "?x=y&&calc",
            "/;calc",
            "/$(calc)",
            "/`calc`",
            "/%COMSPEC%",
            "/!COMSPEC!",
            "/%00",
            "/%0d%0a",
            "/\"x\"",
            "/x^&calc",
            "/<x>",
            "/'x'",
        ] {
            assert!(
                validate_http_url(&format!("http://evil.com{suffix}")).is_err(),
                "{suffix:?}"
            );
        }
    }
}
