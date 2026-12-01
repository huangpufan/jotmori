use tauri::{
    menu::{CheckMenuItem, Menu, MenuBuilder, SubmenuBuilder},
    AppHandle, Wry,
};

pub const MENU_OPEN: &str = "open";
pub const MENU_NEW_NOTE: &str = "new_note";
pub const MENU_CAPTURE_CLIPBOARD: &str = "capture_clipboard";
pub const MENU_RECENT_PREFIX: &str = "recent:";
pub const MENU_PIN: &str = "pin";
pub const MENU_QUIT: &str = "quit";

pub struct TrayRecentNote {
    pub id: String,
    pub title: String,
}

pub struct TrayLabels {
    pub open: &'static str,
    pub new_note: &'static str,
    pub capture_clipboard: &'static str,
    pub recent: &'static str,
    pub untitled: &'static str,
    pub pin: &'static str,
    pub quit: &'static str,
}

#[cfg(windows)]
fn system_locale() -> String {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultLocaleName(name: *mut u16, capacity: i32) -> i32;
    }
    let mut name = [0; 85]; // LOCALE_NAME_MAX_LENGTH, including NUL.
    let count = unsafe { GetUserDefaultLocaleName(name.as_mut_ptr(), name.len() as i32) };
    String::from_utf16_lossy(&name[..(count as usize).saturating_sub(1)])
}

#[cfg(not(windows))]
fn system_locale() -> String {
    ["LC_ALL", "LANG"]
        .into_iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.is_empty())
        .unwrap_or_default()
}

fn uses_english(setting: &str, system: impl FnOnce() -> String) -> bool {
    if setting != "system" {
        return setting.eq_ignore_ascii_case("en-US");
    }
    let language = system();
    !language.is_empty() && !language.to_ascii_lowercase().starts_with("zh")
}

pub fn tray_labels(locale: &str) -> TrayLabels {
    if uses_english(locale, system_locale) {
        TrayLabels {
            open: "Open Jotmori",
            new_note: "New note",
            capture_clipboard: "Capture clipboard",
            recent: "Recent notes",
            untitled: "Untitled",
            pin: "Always on top",
            quit: "Quit",
        }
    } else {
        TrayLabels {
            open: "打开 Jotmori",
            new_note: "新建便签",
            capture_clipboard: "采集剪贴板",
            recent: "最近便签",
            untitled: "无标题",
            pin: "置顶",
            quit: "退出",
        }
    }
}

pub fn recent_note_id(menu_id: &str) -> Option<&str> {
    menu_id
        .strip_prefix(MENU_RECENT_PREFIX)
        .filter(|id| !id.is_empty())
}

fn tray_title(title: &str, fallback: &str) -> String {
    const LIMIT: usize = 36;
    let title = title.trim_matches(|c: char| c.is_control() || c.is_whitespace());
    if title.is_empty() {
        return fallback.to_owned();
    }
    let (title, _) = notes_core::search::display_title_and_preview(title);
    if title == "未命名" {
        return fallback.to_owned();
    }
    let mut chars = title.chars().map(|c| {
        if c.is_control() || c.is_whitespace() {
            ' '
        } else {
            c
        }
    });
    let mut text: String = chars.by_ref().take(LIMIT).collect();
    if chars.next().is_some() {
        let mut next = text.pop().unwrap();
        // Back up if the cutoff falls inside a joined emoji, skin tone or variation sequence.
        while text.ends_with('\u{200d}')
            || matches!(next, '\u{200d}' | '\u{fe0e}' | '\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}' | '\u{0300}'..='\u{036f}')
        {
            let Some(previous) = text.pop() else { break };
            next = previous;
        }
        if ('🇦'..='🇿').contains(&next)
            && text
                .chars()
                .rev()
                .take_while(|c| ('🇦'..='🇿').contains(c))
                .count()
                % 2
                == 1
        {
            text.pop();
        }
        text.truncate(text.trim_end().len());
        text.push('…');
    }
    text
}

pub fn build_tray_menu(
    app: &AppHandle,
    locale: &str,
    pinned: bool,
    recent: &[TrayRecentNote],
) -> Result<(Menu<Wry>, CheckMenuItem<Wry>), String> {
    let labels = tray_labels(locale);
    let pin = CheckMenuItem::with_id(app, MENU_PIN, labels.pin, true, pinned, None::<&str>)
        .map_err(|e| e.to_string())?;
    let mut menu = MenuBuilder::new(app)
        .text(MENU_OPEN, labels.open)
        .text(MENU_NEW_NOTE, labels.new_note)
        .text(MENU_CAPTURE_CLIPBOARD, labels.capture_clipboard);
    let mut notes = recent.iter().filter(|note| !note.id.is_empty()).peekable();
    if notes.peek().is_some() {
        let mut submenu = SubmenuBuilder::new(app, labels.recent);
        for note in notes {
            // Native menu labels interpret a lone ampersand as a mnemonic.
            let label = tray_title(&note.title, labels.untitled).replace('&', "&&");
            submenu = submenu.text(format!("{MENU_RECENT_PREFIX}{}", note.id), label);
        }
        menu = menu.item(&submenu.build().map_err(|e| e.to_string())?);
    }
    let menu = menu
        .separator()
        .item(&pin)
        .text(MENU_QUIT, labels.quit)
        .build()
        .map_err(|e| e.to_string())?;
    Ok((menu, pin))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_uses_requested_language() {
        let zh = tray_labels("zh-CN");
        let en = tray_labels("en-US");
        assert_eq!(
            (zh.open, zh.recent, zh.quit),
            ("打开 Jotmori", "最近便签", "退出")
        );
        assert_eq!(
            (en.new_note, en.capture_clipboard, en.pin),
            ("New note", "Capture clipboard", "Always on top")
        );
    }

    #[test]
    fn system_language_tracks_chinese_and_other_locales() {
        for (system, english) in [
            ("en-GB", true),
            ("fr_FR.UTF-8", true),
            ("zh-Hant", false),
            ("ZH_CN.UTF-8", false),
            ("", false),
        ] {
            assert_eq!(uses_english("system", || system.into()), english);
        }
        assert!(uses_english("en-US", || panic!("explicit locale")));
        assert!(!uses_english("zh-CN", || panic!("explicit locale")));
    }

    #[test]
    fn titles_use_markdown_display_text_and_localized_fallback() {
        let fallback = tray_labels("en-US").untitled;
        for title in ["", "未命名", "  未命名  "] {
            assert_eq!(tray_title(title, fallback), "Untitled");
        }
        for (source, expected) in [
            ("# **Heading**", "Heading"),
            ("`a_b`", "a_b"),
            ("#tag", "#tag"),
        ] {
            assert_eq!(tray_title(source, fallback), expected);
        }
    }

    #[test]
    fn recent_ids_require_prefix_and_nonempty_id() {
        assert_eq!(recent_note_id("recent:abc"), Some("abc"));
        assert_eq!(recent_note_id("recent:abc:2"), Some("abc:2"));
        assert_eq!(recent_note_id("recent:"), None);
        assert_eq!(recent_note_id(MENU_OPEN), None);
    }

    #[test]
    fn titles_fit_36_characters_with_ellipsis_and_intact_emoji() {
        let prefix = "文".repeat(34);
        assert_eq!(
            tray_title(&format!("{prefix}🙂好"), ""),
            format!("{prefix}🙂好")
        );
        assert_eq!(
            tray_title(&format!("{prefix}🙂好长"), ""),
            format!("{prefix}🙂…")
        );
        for emoji in ["🧑‍💻", "👋🏽", "🇨🇳"] {
            assert_eq!(
                tray_title(&format!("{prefix}{emoji}好长"), ""),
                format!("{prefix}…")
            );
        }
        assert_eq!(tray_title("\t \n", "无标题"), "无标题");
        assert_eq!(tray_title("a\tb\0c", ""), "a b c");
    }
}
