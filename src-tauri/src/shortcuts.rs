use super::{
    commands::trigger_capture_clipboard,
    err,
    window_state::{report, request_lifecycle, show_with_instant, window},
    Desktop,
    Result,
};
use std::{sync::atomic::Ordering, time::Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_global_shortcut::{
    GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

#[tauri::command]
pub(super) async fn set_shortcut(
    app: AppHandle,
    state: State<'_, Desktop>,
    value: String,
) -> Result<String> {
    let _guard = state.settings_lock.lock().await;
    let next: Shortcut = value
        .parse()
        .map_err(|_| "快捷键格式无效，例如 Ctrl+Alt+N".to_string())?;
    if !next
        .mods
        .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
    {
        return Err("快捷键至少需要 Ctrl、Alt 或 Win 中的一个修饰键".into());
    }
    let (old, capture_reg) = {
        let c = state.config.lock().map_err(err)?;
        (c.registered, c.capture_registered)
    };
    if capture_reg == Some(next) {
        return Err("该快捷键已用于剪贴板速记，请换一组再试。".into());
    }
    if old == Some(next) {
        return Ok(state.config.lock().map_err(err)?.shortcut.clone());
    }
    // Register first: a conflicting replacement never releases the working shortcut.
    app.global_shortcut().register(next).map_err(|_| {
        "这个快捷键已被占用或无法注册。原有快捷键仍然保留，可换一组再试。".to_string()
    })?;
    let saved = value.clone();
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("shortcut", &saved))
        .await
    {
        let _ = app.global_shortcut().unregister(next);
        return Err(e);
    }
    if let Some(old) = old {
        if let Err(e) = app.global_shortcut().unregister(old) {
            // Keep the previous registration and persistent setting in agreement.
            let previous = state.config.lock().map_err(err)?.shortcut.clone();
            let _ = app.global_shortcut().unregister(next);
            state
                .db
                .call(move |s| s.set_setting("shortcut", &previous))
                .await?;
            return Err(format!("无法替换原有快捷键：{e}"));
        }
    }
    let mut c = state.config.lock().map_err(err)?;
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
    let trimmed = value.trim().to_string();
    let (old, main_reg) = {
        let c = state.config.lock().map_err(err)?;
        (c.capture_registered, c.registered)
    };
    if trimmed.is_empty() {
        state
            .db
            .call(|s| s.set_setting("capture_shortcut", ""))
            .await?;
        if let Some(old) = old {
            let _ = app.global_shortcut().unregister(old);
        }
        let mut c = state.config.lock().map_err(err)?;
        c.capture_registered = None;
        c.capture_shortcut.clear();
        c.capture_shortcut_error = None;
        return Ok(String::new());
    }
    let next: Shortcut = trimmed
        .parse()
        .map_err(|_| "快捷键格式无效，例如 Ctrl+Alt+Shift+C".to_string())?;
    if !next
        .mods
        .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
    {
        return Err("快捷键至少需要 Ctrl、Alt 或 Win 中的一个修饰键".into());
    }
    if main_reg == Some(next) {
        return Err("该快捷键已用于主呼出，请换一组再试。".into());
    }
    if old == Some(next) {
        return Ok(state.config.lock().map_err(err)?.capture_shortcut.clone());
    }
    app.global_shortcut().register(next).map_err(|_| {
        "这个快捷键已被占用或无法注册。原有快捷键仍然保留，可换一组再试。".to_string()
    })?;
    let saved = trimmed.clone();
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("capture_shortcut", &saved))
        .await
    {
        let _ = app.global_shortcut().unregister(next);
        return Err(e);
    }
    if let Some(old) = old {
        let _ = app.global_shortcut().unregister(old);
    }
    let mut c = state.config.lock().map_err(err)?;
    c.capture_registered = Some(next);
    c.capture_shortcut = trimmed.clone();
    c.capture_shortcut_error = None;
    Ok(trimmed)
}

pub(super) fn handle_shortcut(app: &AppHandle, shortcut: &Shortcut, event: ShortcutEvent) {
    let received = Instant::now();
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    let (is_main, is_capture) = state
        .config
        .lock()
        .ok()
        .map(|c| {
            (
                c.registered.as_ref() == Some(shortcut),
                c.capture_registered.as_ref() == Some(shortcut),
            )
        })
        .unwrap_or((false, false));
    if is_capture {
        if event.state() == ShortcutState::Released {
            state.capture_hotkey_down.store(false, Ordering::SeqCst);
            return;
        }
        if state.capture_hotkey_down.swap(true, Ordering::SeqCst) {
            return;
        }
        trigger_capture_clipboard(app);
        return;
    }
    if !is_main {
        return;
    }
    if event.state() == ShortcutState::Released {
        state.hotkey_down.store(false, Ordering::SeqCst);
        return;
    }
    if state.hotkey_down.swap(true, Ordering::SeqCst) {
        return;
    }
    match window(app).and_then(|w| {
        Ok(w.is_visible().map_err(err)? && w.is_focused().map_err(err)?)
    }) {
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
    let parsed = shortcut.parse::<Shortcut>();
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
        match capture_shortcut.parse::<Shortcut>() {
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
