use super::{
    commands::trigger_capture_clipboard,
    err,
    window_state::{report, request_lifecycle, show_with_instant, window},
    Desktop, Result,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_global_shortcut::{
    GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

fn parse_shortcut(value: &str) -> Result<Shortcut> {
    let key: Shortcut = value
        .parse()
        .map_err(|_| "快捷键格式无效，例如 Ctrl+Alt+N".to_string())?;
    if !key
        .mods
        .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
    {
        return Err("快捷键至少需要 Ctrl、Alt 或 Win 中的一个修饰键".into());
    }
    Ok(key)
}

async fn replace_registration(
    app: &AppHandle,
    state: &Desktop,
    setting: &'static str,
    old: Option<Shortcut>,
    next: Option<Shortcut>,
    previous: String,
    value: &str,
) -> Result<()> {
    // A conflicting replacement must leave the working shortcut registered.
    if let Some(next) = next {
        app.global_shortcut().register(next).map_err(|_| {
            "这个快捷键已被占用或无法注册。原有快捷键仍然保留，可换一组再试。".to_string()
        })?;
    }
    let saved = value.to_owned();
    if let Err(e) = state.db.call(move |s| s.set_setting(setting, &saved)).await {
        if let Some(next) = next {
            app.global_shortcut()
                .unregister(next)
                .map_err(|undo| format!("{e}；无法撤销新快捷键：{undo}"))?;
        }
        return Err(e);
    }
    if let Some(old) = old {
        if let Err(e) = app.global_shortcut().unregister(old) {
            let undo = next
                .map(|s| app.global_shortcut().unregister(s))
                .transpose();
            state
                .db
                .call(move |s| s.set_setting(setting, &previous))
                .await
                .map_err(|restore| format!("无法注销原有快捷键：{e}；无法恢复设置：{restore}"))?;
            undo.map_err(|undo| format!("无法注销原有快捷键：{e}；无法撤销新快捷键：{undo}"))?;
            return Err(format!("无法注销原有快捷键：{e}"));
        }
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn set_shortcut(
    app: AppHandle,
    state: State<'_, Desktop>,
    value: String,
) -> Result<String> {
    let _guard = state.settings_lock.lock().await;
    state.hotkey_down.store(false, Ordering::SeqCst);
    let next = parse_shortcut(&value)?;
    let (old, previous) = {
        let c = state.config.lock().map_err(err)?;
        if c.capture_registered == Some(next) {
            return Err("该快捷键已用于剪贴板速记，请换一组再试。".into());
        }
        if c.registered == Some(next) {
            return Ok(c.shortcut.clone());
        }
        (c.registered, c.shortcut.clone())
    };
    replace_registration(&app, &state, "shortcut", old, Some(next), previous, &value).await?;
    let mut c = state.config.lock().map_err(err)?;
    state.hotkey_down.store(false, Ordering::SeqCst);
    c.registered = Some(next);
    c.shortcut = value.clone();
    c.shortcut_error = None;
    Ok(value)
}

#[tauri::command]
pub(super) async fn set_capture_shortcut(
    app: AppHandle,
    state: State<'_, Desktop>,
    value: String,
) -> Result<String> {
    let _guard = state.settings_lock.lock().await;
    state.capture_hotkey_down.store(false, Ordering::SeqCst);
    let value = value.trim().to_owned();
    let next = if value.is_empty() {
        None
    } else {
        Some(parse_shortcut(&value)?)
    };
    let (old, previous) = {
        let c = state.config.lock().map_err(err)?;
        if next.is_some() && next == c.registered {
            return Err("该快捷键已用于主呼出，请换一组再试。".into());
        }
        if next.is_some() && next == c.capture_registered {
            return Ok(c.capture_shortcut.clone());
        }
        (c.capture_registered, c.capture_shortcut.clone())
    };
    replace_registration(
        &app,
        &state,
        "capture_shortcut",
        old,
        next,
        previous,
        &value,
    )
    .await?;
    let mut c = state.config.lock().map_err(err)?;
    state.capture_hotkey_down.store(false, Ordering::SeqCst);
    c.capture_registered = next;
    c.capture_shortcut = value.clone();
    c.capture_shortcut_error = None;
    Ok(value)
}

fn accept_press(down: &AtomicBool, last_press: &Mutex<Option<Instant>>, now: Instant) -> bool {
    let mut last = last_press.lock().unwrap_or_else(|e| e.into_inner());
    // Refresh on repeats too: a held key must not fire every 1.5 seconds.
    let previous = last.replace(now);
    !down.swap(true, Ordering::SeqCst)
        || previous.is_none_or(|t| now.saturating_duration_since(t) > Duration::from_millis(1500))
}

pub(super) fn handle_shortcut(app: &AppHandle, shortcut: &Shortcut, event: ShortcutEvent) {
    let received = Instant::now();
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    static MAIN_LAST_PRESS: Mutex<Option<Instant>> = Mutex::new(None);
    static CAPTURE_LAST_PRESS: Mutex<Option<Instant>> = Mutex::new(None);
    let is_capture = {
        let Ok(c) = state.config.lock() else { return };
        let is_capture = c.capture_registered.as_ref() == Some(shortcut);
        let (down, last) = if is_capture {
            (&state.capture_hotkey_down, &CAPTURE_LAST_PRESS)
        } else if c.registered.as_ref() == Some(shortcut) {
            (&state.hotkey_down, &MAIN_LAST_PRESS)
        } else {
            return;
        };
        if event.state() == ShortcutState::Released {
            down.store(false, Ordering::SeqCst);
            return;
        }
        if !accept_press(down, last, received) {
            return;
        }
        is_capture
    };
    if is_capture {
        trigger_capture_clipboard(app);
        return;
    }
    match window(app).and_then(|w| Ok(w.is_visible().map_err(err)? && w.is_focused().map_err(err)?))
    {
        Ok(true) => request_lifecycle(app, "hide"),
        Ok(false) => {
            if let Err(e) = show_with_instant(app, received) {
                report(app, e);
            }
        }
        Err(e) => report(app, e),
    }
}

pub(super) fn register_main(app: &AppHandle, shortcut: &str) -> (Option<Shortcut>, Option<String>) {
    let parsed = parse_shortcut(shortcut);
    match parsed {
        Ok(s) => match app.global_shortcut().register(s) {
            Ok(()) => (Some(s), None),
            Err(_) => (
                None,
                Some(format!(
                    "快捷键 {} 已被占用或无法注册。可从托盘打开，在设置中更换。",
                    shortcut
                )),
            ),
        },
        Err(_) => (None, Some("保存的快捷键格式无效，请在设置中更换。".into())),
    }
}

pub(super) fn register_capture(
    app: &AppHandle,
    capture_shortcut: &str,
    registered: Option<Shortcut>,
) -> (Option<Shortcut>, Option<String>) {
    if capture_shortcut.trim().is_empty() {
        (None, None)
    } else {
        match parse_shortcut(capture_shortcut) {
            Ok(s) if registered != Some(s) => match app.global_shortcut().register(s) {
                Ok(()) => (Some(s), None),
                Err(_) => (
                    None,
                    Some(format!(
                        "速记快捷键 {} 已被占用，请在设置中更换。",
                        capture_shortcut
                    )),
                ),
            },
            _ => (None, Some("保存的速记快捷键无效或与主快捷键冲突。".into())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn held_key_suppresses_continuous_repeat_and_recovers_after_a_gap() {
        let down = AtomicBool::new(false);
        let last = Mutex::new(None);
        let start = Instant::now();
        let press = |ms| accept_press(&down, &last, start + Duration::from_millis(ms));
        assert!(press(0));
        for ms in [100, 1200, 2200, 3700] {
            assert!(!press(ms));
        }
        assert!(press(5201));
        down.store(false, Ordering::SeqCst);
        assert!(press(5220));
    }

    #[test]
    fn startup_and_settings_require_a_command_modifier() {
        for invalid in ["F2", "Shift+F2"] {
            assert!(parse_shortcut(invalid).is_err());
        }
        for valid in ["Alt+F2", "Ctrl+Alt+N", "Super+Shift+C"] {
            assert!(parse_shortcut(valid).is_ok());
        }
    }
}
