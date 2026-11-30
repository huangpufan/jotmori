#[cfg(windows)]
mod windows_memory;

use notes_core::{
    geometry::{fit, WorkArea},
    Database, Geometry, Request, Settings,
};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WebviewWindow,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

type Result<T> = std::result::Result<T, String>;
struct Desktop {
    db: Database,
    config: Mutex<Config>,
    settings_lock: tauri::async_runtime::Mutex<()>,
    pin_menu: CheckMenuItem<tauri::Wry>,
    boot_ready: AtomicBool,
    startup_notice: Option<String>,
    lifecycle_pending: AtomicBool,
    exit_allowed: AtomicBool,
    hotkey_down: AtomicBool,
    geometry_seq: AtomicU64,
    data_path: String,
}
struct Config {
    pinned: bool,
    shortcut: String,
    registered: Option<Shortcut>,
    shortcut_error: Option<String>,
    autostart: bool,
    autostart_error: Option<String>,
}
#[derive(Serialize)]
struct DesktopInfo {
    pinned: bool,
    shortcut: String,
    shortcut_error: Option<String>,
    autostart_error: Option<String>,
    data_path: String,
}
fn window(app: &AppHandle) -> Result<WebviewWindow> {
    app.get_webview_window("main")
        .ok_or("便签窗口不可用".into())
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
async fn data(
    app: AppHandle,
    state: State<'_, Desktop>,
    request: Request,
) -> Result<serde_json::Value> {
    let bootstrap = matches!(request, Request::Bootstrap);
    let response = state.db.request(request).await?;
    if bootstrap {
        state.boot_ready.store(true, Ordering::SeqCst);
        if let Some(notice) = &state.startup_notice {
            let _ = app.emit("desktop-error", notice);
        }
    }
    Ok(response)
}
#[tauri::command]
fn desktop_info(state: State<'_, Desktop>) -> Result<DesktopInfo> {
    let c = state.config.lock().map_err(err)?;
    Ok(DesktopInfo {
        pinned: c.pinned,
        shortcut: c.shortcut.clone(),
        shortcut_error: c.shortcut_error.clone(),
        autostart_error: c.autostart_error.clone(),
        data_path: state.data_path.clone(),
    })
}
#[tauri::command]
async fn set_pinned(app: AppHandle, state: State<'_, Desktop>, value: bool) -> Result<bool> {
    let _guard = state.settings_lock.lock().await;
    let old = state.config.lock().map_err(err)?.pinned;
    window(&app)?.set_always_on_top(value).map_err(err)?;
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("pinned", if value { "true" } else { "false" }))
        .await
    {
        window(&app)?.set_always_on_top(old).map_err(err)?;
        return Err(e);
    }
    state.config.lock().map_err(err)?.pinned = value;
    state.pin_menu.set_checked(value).map_err(err)?;
    app.emit("pinned-changed", value).map_err(err)?;
    Ok(value)
}
#[tauri::command]
async fn set_shortcut(app: AppHandle, state: State<'_, Desktop>, value: String) -> Result<String> {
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
    let old = state.config.lock().map_err(err)?.registered;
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
const AUTOSTART_FLAG: &str = "--autostart";

#[derive(Debug, PartialEq)]
enum StartupAutostartPolicy {
    Apply(bool),
    PreserveExisting(String),
}

fn resolve_startup_state(
    settings_res: Result<Settings>,
    geometry_res: Result<Option<Geometry>>,
) -> (
    Settings,
    Option<Geometry>,
    StartupAutostartPolicy,
    Option<String>,
) {
    let (settings, policy) = match settings_res {
        Ok(s) => {
            let policy = StartupAutostartPolicy::Apply(s.autostart);
            (s, policy)
        }
        Err(e) => (
            Settings {
                theme: "system".into(),
                shortcut: "Ctrl+Alt+N".into(),
                pinned: false,
                autostart: false,
                active_id: String::new(),
            },
            StartupAutostartPolicy::PreserveExisting(format!(
                "无法读取开机启动设置，已保留系统当前状态：{e}"
            )),
        ),
    };
    let (geometry, notice) = match geometry_res {
        Ok(g) => (g, None),
        Err(e) => (None, Some(format!("无法恢复窗口位置，已使用默认位置：{e}"))),
    };
    (settings, geometry, policy, notice)
}

fn launched_by_autostart(args: impl IntoIterator<Item = impl AsRef<str>>) -> bool {
    args.into_iter().any(|arg| arg.as_ref() == AUTOSTART_FLAG)
}

fn with_hidden_login_flag(command: &str) -> Option<String> {
    if command
        .split_whitespace()
        .any(|token| token == AUTOSTART_FLAG)
    {
        return None;
    }
    Some(format!("{} {AUTOSTART_FLAG}", command.trim_end()))
}

fn apply_autostart(app: &AppHandle, enable: bool) -> Result<()> {
    let manager = app.autolaunch();
    let current = manager
        .is_enabled()
        .map_err(|e| format!("无法读取开机启动状态：{e}"))?;
    if enable {
        if current {
            // Keep the existing program path. Only add the flag that hides the window.
            return ensure_hidden_login_flag(&app.package_info().name);
        }
        return manager
            .enable()
            .map_err(|e| format!("无法启用开机启动：{e}"));
    }
    if !current {
        return Ok(());
    }
    manager
        .disable()
        .map_err(|e| format!("无法关闭开机启动：{e}"))
}

fn ensure_hidden_login_flag(app_name: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return patch_windows_login_command(app_name);
    }
    #[cfg(target_os = "linux")]
    {
        return patch_linux_login_command(app_name);
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = app_name;
        Ok(())
    }
}

#[cfg(windows)]
fn patch_windows_login_command(app_name: &str) -> Result<()> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE};
    use winreg::RegKey;
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(
            "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run",
            KEY_READ | KEY_SET_VALUE,
        )
        .map_err(|e| format!("无法打开开机启动项：{e}"))?;
    let current: String = key
        .get_value(app_name)
        .map_err(|e| format!("无法读取开机启动项：{e}"))?;
    if let Some(updated) = with_hidden_login_flag(&current) {
        key.set_value(app_name, &updated)
            .map_err(|e| format!("无法更新开机启动项：{e}"))?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn patch_linux_login_command(app_name: &str) -> Result<()> {
    let home = std::env::var("HOME").map_err(|_| "无法定位开机启动文件".to_string())?;
    let path = std::path::PathBuf::from(home)
        .join(".config/autostart")
        .join(format!("{app_name}.desktop"));
    let text = std::fs::read_to_string(&path).map_err(|e| format!("无法读取开机启动项：{e}"))?;
    let mut changed = false;
    let updated: String = text
        .lines()
        .map(|line| {
            let Some(command) = line.strip_prefix("Exec=") else {
                return line.to_string();
            };
            match with_hidden_login_flag(command) {
                Some(command) => {
                    changed = true;
                    format!("Exec={command}")
                }
                None => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    if changed {
        let updated = if text.ends_with('\n') {
            format!("{updated}\n")
        } else {
            updated
        };
        std::fs::write(&path, updated).map_err(|e| format!("无法更新开机启动项：{e}"))?;
    }
    Ok(())
}
#[tauri::command]
async fn set_autostart(app: AppHandle, state: State<'_, Desktop>, value: bool) -> Result<bool> {
    let _guard = state.settings_lock.lock().await;
    let old = state.config.lock().map_err(err)?.autostart;
    apply_autostart(&app, value)?;
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("autostart", if value { "true" } else { "false" }))
        .await
    {
        let _ = apply_autostart(&app, old);
        return Err(e);
    }
    let mut c = state.config.lock().map_err(err)?;
    c.autostart = value;
    c.autostart_error = None;
    Ok(value)
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum WindowAction {
    Hide,
    Quit,
    #[serde(alias = "quit_without_session")]
    ForceQuit,
    Show,
    Drag,
    Cancel,
}
#[tauri::command]
async fn window_action(
    app: AppHandle,
    state: State<'_, Desktop>,
    action: WindowAction,
) -> Result<()> {
    match action {
        WindowAction::ForceQuit => {
            let _ = persist_geometry(&app).await;
            allow_exit(&app, &state);
            Ok(())
        }
        WindowAction::Hide | WindowAction::Quit => {
            // The webview has drained its saves and snapshots; commit window state before acting.
            persist_geometry(&app).await?;
            if matches!(action, WindowAction::Quit) {
                allow_exit(&app, &state);
            } else {
                window(&app)?.hide().map_err(err)?;
                state.lifecycle_pending.store(false, Ordering::SeqCst);
            }
            Ok(())
        }
        WindowAction::Show => show(&app),
        WindowAction::Drag => window(&app)?.start_dragging().map_err(err),
        WindowAction::Cancel => {
            state.lifecycle_pending.store(false, Ordering::SeqCst);
            Ok(())
        }
    }
}
fn read_geometry(w: &WebviewWindow) -> Result<Geometry> {
    let pos = w.outer_position().map_err(err)?;
    let size = w
        .inner_size()
        .map_err(err)?
        .to_logical::<f64>(w.scale_factor().map_err(err)?);
    Ok(Geometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}
fn fit_window(w: &WebviewWindow, geometry: &Geometry) -> Result<()> {
    let mut monitors = w.available_monitors().map_err(err)?;
    if let Some(primary) = w.primary_monitor().map_err(err)? {
        monitors.sort_by_key(|m| m.position() != primary.position());
    }
    let areas: Vec<_> = monitors
        .iter()
        .map(|m| {
            let a = m.work_area();
            WorkArea {
                x: a.position.x,
                y: a.position.y,
                width: a.size.width,
                height: a.size.height,
                scale: m.scale_factor(),
            }
        })
        .collect();
    let target = fit(geometry, &areas);
    if (geometry.width - target.width).abs() > 0.5 || (geometry.height - target.height).abs() > 0.5
    {
        w.set_size(tauri::LogicalSize::new(target.width, target.height))
            .map_err(err)?;
    }
    if geometry.x != target.x || geometry.y != target.y {
        w.set_position(tauri::PhysicalPosition::new(target.x, target.y))
            .map_err(err)?;
    }
    Ok(())
}
async fn persist_geometry(app: &AppHandle) -> Result<()> {
    let w = window(app)?;
    if w.is_minimized().map_err(err)? {
        return Ok(());
    }
    let g = read_geometry(&w)?;
    app.state::<Desktop>()
        .db
        .call(move |s| s.set_geometry(&g))
        .await
}
fn show(app: &AppHandle) -> Result<()> {
    let w = window(app)?;
    w.unminimize().map_err(err)?;
    fit_window(&w, &read_geometry(&w)?)?;
    w.show().map_err(err)?;
    w.set_focus().map_err(err)?;
    app.emit("focus-editor", ()).map_err(err)
}
fn report(app: &AppHandle, message: impl std::fmt::Display) {
    // Errors contain no note bodies. Keep the window available for recovery.
    let _ = show(app);
    let _ = app.emit("desktop-error", message.to_string());
}
fn allow_exit(app: &AppHandle, state: &Desktop) {
    state.exit_allowed.store(true, Ordering::SeqCst);
    state.lifecycle_pending.store(false, Ordering::SeqCst);
    app.exit(0);
}
fn request_lifecycle(app: &AppHandle, action: &str) {
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    // The editor can receive a note only after bootstrap succeeds.
    if action == "quit" && !state.boot_ready.load(Ordering::SeqCst) {
        allow_exit(app, &state);
        return;
    }
    if state.lifecycle_pending.swap(true, Ordering::SeqCst) && action != "quit" {
        return;
    }
    // Resume a hidden WebView before asking it to flush. Never use a timeout that discards text.
    if action == "quit" {
        if let Err(e) = show(app) {
            report(app, e);
        }
    }
    if let Err(e) = app.emit("lifecycle-request", action) {
        if action == "quit" {
            allow_exit(app, &state);
        } else {
            state.lifecycle_pending.store(false, Ordering::SeqCst);
            report(app, e);
        }
    }
}
fn geometry_changed(app: &AppHandle) {
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    let seq = state.geometry_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        let state = app.state::<Desktop>();
        if state.geometry_seq.load(Ordering::SeqCst) != seq {
            return;
        }
        let result = async {
            let w = window(&app)?;
            if w.is_minimized().map_err(err)? {
                return Ok(());
            }
            fit_window(&w, &read_geometry(&w)?)?;
            persist_geometry(&app).await
        }
        .await;
        if let Err(e) = result {
            report(&app, e);
        }
    });
}
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.on_page_load(windows_memory::page_loaded);
    builder
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_FLAG]),
        ))
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            // A second login launch must not uncover a window the user has not asked for.
            if launched_by_autostart(args) {
                return;
            }
            if let Err(e) = show(app) {
                report(app, e);
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    let Some(state) = app.try_state::<Desktop>() else {
                        return;
                    };
                    if state.config.lock().ok().and_then(|c| c.registered).as_ref()
                        != Some(shortcut)
                    {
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
                            if let Err(e) = show(app) {
                                report(app, e);
                            }
                        }
                        Err(e) => report(app, e),
                    }
                })
                .build(),
        )
        .setup(|app| {
            let path = app.path().app_local_data_dir()?.join("notes.db");
            let db = Database::new(path.clone());
            let settings_res = tauri::async_runtime::block_on(db.call(|s| s.settings()));
            let geometry_res = tauri::async_runtime::block_on(db.call(|s| s.geometry()));
            let (settings, geometry, policy, startup_notice) =
                resolve_startup_state(settings_res, geometry_res);
            let pin_menu =
                CheckMenuItem::with_id(app, "pin", "置顶", true, settings.pinned, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "打开 Jotmori", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &pin_menu, &quit])?;
            let parsed = settings.shortcut.parse::<Shortcut>();
            let (registered, shortcut_error) = match parsed {
                Ok(s) => match app.global_shortcut().register(s) {
                    Ok(()) => (Some(s), None),
                    Err(_) => (
                        None,
                        Some(format!(
                            "快捷键 {} 已被占用或无法注册。可从托盘打开，在设置中更换。",
                            settings.shortcut
                        )),
                    ),
                },
                Err(_) => (None, Some("保存的快捷键格式无效，请在设置中更换。".into())),
            };
            let autostart_error = match policy {
                StartupAutostartPolicy::Apply(enable) => {
                    apply_autostart(app.handle(), enable).err()
                }
                StartupAutostartPolicy::PreserveExisting(msg) => Some(msg),
            };
            app.manage(Desktop {
                db,
                config: Mutex::new(Config {
                    pinned: settings.pinned,
                    shortcut: settings.shortcut,
                    registered,
                    shortcut_error,
                    autostart: settings.autostart,
                    autostart_error,
                }),
                settings_lock: tauri::async_runtime::Mutex::new(()),
                pin_menu,
                boot_ready: AtomicBool::new(false),
                startup_notice,
                lifecycle_pending: AtomicBool::new(false),
                exit_allowed: AtomicBool::new(false),
                hotkey_down: AtomicBool::new(false),
                geometry_seq: AtomicU64::new(0),
                data_path: path.to_string_lossy().into(),
            });
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().ok_or("missing app icon")?.clone())
                .tooltip("Jotmori · 随手记")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Err(e) = show(app) {
                            report(app, e);
                        }
                    }
                    "quit" => request_lifecycle(app, "quit"),
                    "pin" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = app.state::<Desktop>();
                            let value = state.config.lock().map(|c| !c.pinned).unwrap_or(false);
                            if let Err(e) = set_pinned(app.clone(), state, value).await {
                                report(&app, e);
                            }
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        if let Err(e) = show(tray.app_handle()) {
                            report(tray.app_handle(), e);
                        }
                    }
                })
                .build(app)?;
            let w = app.get_webview_window("main").ok_or("missing window")?;
            w.set_always_on_top(settings.pinned)?;
            if let Some(g) = geometry {
                w.set_size(tauri::LogicalSize::new(g.width, g.height))?;
                w.set_position(tauri::PhysicalPosition::new(g.x, g.y))?;
                fit_window(&w, &g)?;
            }
            // Manual launches open the note. Login launches stay in the tray until summoned.
            if !launched_by_autostart(std::env::args()) {
                show(app.handle())?;
            }
            Ok(())
        })
        .on_window_event(|w, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                // An ordinary close hides a live session after its saves drain.
                let Some(state) = w.try_state::<Desktop>() else {
                    return;
                };
                api.prevent_close();
                if state.boot_ready.load(Ordering::SeqCst) {
                    request_lifecycle(w.app_handle(), "hide");
                } else {
                    allow_exit(w.app_handle(), &state);
                }
            }
            tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. } => geometry_changed(w.app_handle()),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            data,
            desktop_info,
            #[cfg(windows)]
            windows_memory::set_memory_idle,
            set_pinned,
            set_shortcut,
            set_autostart,
            window_action
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 Jotmori")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                let Some(state) = app.try_state::<Desktop>() else {
                    return;
                };
                if !state.exit_allowed.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    request_lifecycle(app, "quit");
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved_settings(autostart: bool) -> Settings {
        Settings {
            theme: "dark".into(),
            shortcut: "Ctrl+Shift+J".into(),
            pinned: true,
            autostart,
            active_id: "last-note".into(),
        }
    }

    #[test]
    fn corrupt_geometry_keeps_all_saved_settings() {
        let saved = saved_settings(true);
        let (settings, geometry, policy, notice) =
            resolve_startup_state(Ok(saved.clone()), Err("invalid JSON".into()));
        assert_eq!(
            serde_json::to_value(settings).unwrap(),
            serde_json::to_value(saved).unwrap()
        );
        assert!(geometry.is_none());
        assert_eq!(policy, StartupAutostartPolicy::Apply(true));
        assert!(notice.unwrap().contains("invalid JSON"));
    }

    #[test]
    fn unreadable_settings_preserve_os_autostart_and_valid_geometry() {
        let saved = Geometry {
            x: 35,
            y: -10,
            width: 480.0,
            height: 600.0,
        };
        let (settings, geometry, policy, notice) =
            resolve_startup_state(Err("locked".into()), Ok(Some(saved.clone())));
        assert_eq!(
            policy,
            StartupAutostartPolicy::PreserveExisting(
                "无法读取开机启动设置，已保留系统当前状态：locked".into()
            )
        );
        assert!(!settings.autostart);
        assert_eq!(settings.shortcut, "Ctrl+Alt+N");
        assert_eq!(
            serde_json::to_value(geometry.unwrap()).unwrap(),
            serde_json::to_value(saved).unwrap()
        );
        assert!(notice.is_none());
    }

    #[test]
    fn readable_settings_apply_the_stored_autostart_choice() {
        for enable in [false, true] {
            let (_, _, policy, notice) =
                resolve_startup_state(Ok(saved_settings(enable)), Ok(None));
            assert_eq!(policy, StartupAutostartPolicy::Apply(enable));
            assert!(notice.is_none());
        }
    }

    #[test]
    fn boot_failure_quit_actions_deserialize() {
        for action in [r#""force_quit""#, r#""quit_without_session""#] {
            assert!(matches!(
                serde_json::from_str::<WindowAction>(action),
                Ok(WindowAction::ForceQuit)
            ));
        }
    }

    #[test]
    fn only_the_login_flag_keeps_the_window_hidden() {
        assert!(launched_by_autostart(["jotmori.exe", "--autostart"]));
        assert!(!launched_by_autostart(["jotmori.exe"]));
        assert!(!launched_by_autostart(["jotmori.exe", "--minimized"]));
    }

    #[test]
    fn an_existing_login_command_gains_the_hide_flag_without_a_new_path() {
        assert_eq!(
            super::with_hidden_login_flag(r"C:\Users\hpf\AppData\Local\Jotmori\jotmori.exe"),
            Some(r"C:\Users\hpf\AppData\Local\Jotmori\jotmori.exe --autostart".into())
        );
        assert_eq!(
            super::with_hidden_login_flag(r"C:\Users\hpf\AppData\Local\Jotmori\jotmori.exe "),
            Some(r"C:\Users\hpf\AppData\Local\Jotmori\jotmori.exe --autostart".into())
        );
        assert_eq!(
            super::with_hidden_login_flag(
                r"C:\Users\hpf\AppData\Local\Jotmori\jotmori.exe --autostart"
            ),
            None
        );
    }
}
