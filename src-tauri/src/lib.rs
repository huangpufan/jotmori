mod capture;
mod external_url;
mod recall_trace;
mod tray_menu;
mod windows_dwm;
#[cfg(windows)]
mod windows_memory;

use notes_core::{
    geometry::{fit, WorkArea},
    maintenance, Database, Geometry, Request, Settings,
};
use serde::Serialize;
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    menu::CheckMenuItem,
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
    pin_menu: Mutex<CheckMenuItem<tauri::Wry>>,
    boot_ready: AtomicBool,
    startup_notice: Option<String>,
    lifecycle_pending: AtomicBool,
    exit_allowed: AtomicBool,
    hotkey_down: AtomicBool,
    capture_hotkey_down: AtomicBool,
    geometry_seq: AtomicU64,
    data_path: String,
    data_dir: PathBuf,
    sqlite_version: String,
}
struct Config {
    pinned: bool,
    shortcut: String,
    registered: Option<Shortcut>,
    shortcut_error: Option<String>,
    capture_shortcut: String,
    capture_registered: Option<Shortcut>,
    capture_shortcut_error: Option<String>,
    autostart: bool,
    autostart_error: Option<String>,
    locale: String,
}
#[derive(Serialize)]
struct DesktopInfo {
    pinned: bool,
    shortcut: String,
    shortcut_error: Option<String>,
    capture_shortcut: String,
    capture_shortcut_error: Option<String>,
    autostart_error: Option<String>,
    data_path: String,
    sqlite_version: String,
}
fn window(app: &AppHandle) -> Result<WebviewWindow> {
    app.get_webview_window("main")
        .ok_or("便签窗口不可用".into())
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn timestamp_suffix() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{ms}-{seq}")
}

fn resolve_confined_path(
    base_dir: &Path,
    user_path: Option<String>,
    default_name: &str,
    allow_existing: bool,
) -> Result<PathBuf> {
    let input = Path::new(
        user_path
            .as_deref()
            .filter(|p| !p.trim().is_empty())
            .unwrap_or(default_name),
    );
    let invalid = "请选择指定目录内的路径";
    if input.components().any(|c| c == Component::ParentDir) {
        return Err(invalid.into());
    }

    // Anchor even an as-yet-uncreated output directory to its trusted parent.
    let root = base_dir
        .parent()
        .ok_or(invalid)?
        .canonicalize()
        .map_err(err)?
        .join(base_dir.file_name().ok_or(invalid)?);
    match fs::symlink_metadata(&root) {
        Ok(_) if root.canonicalize().map_err(err)? != root || !root.is_dir() => {
            return Err(invalid.into())
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(err(e)),
        _ => (),
    }
    let relative = if input.is_absolute() {
        input
            .strip_prefix(base_dir)
            .or_else(|_| input.strip_prefix(&root))
            .map_err(|_| invalid)?
    } else {
        input
    };
    let mut path = root.clone();
    let mut exists = true;
    for c in relative.components() {
        let Component::Normal(name) = c else {
            if c == Component::CurDir {
                continue;
            }
            return Err(invalid.into());
        };
        #[cfg(windows)]
        if !valid_windows_component(name) {
            return Err(invalid.into());
        }
        path.push(name);
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                path = path.canonicalize().map_err(err)?;
                if !path.starts_with(&root) {
                    return Err(invalid.into());
                }
                exists = true;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => exists = false,
            Err(e) => return Err(err(e)),
        }
    }
    if path == root {
        return Err(invalid.into());
    }
    if exists && !allow_existing {
        return Err("目标已存在，请选择新文件".into());
    }
    Ok(path)
}

#[cfg(any(windows, test))]
fn valid_windows_component(name: &std::ffi::OsStr) -> bool {
    // DOS aliases and alternate data streams do not denote ordinary child entries.
    let name = name.to_string_lossy();
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    !(name.ends_with([' ', '.'])
        || name.contains([':', '/', '\\', '<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ["COM", "LPT"].iter().any(|p| {
            stem.strip_prefix(p).is_some_and(|n| {
                matches!(
                    n,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        }))
}

fn backup_source(data_dir: &Path, backup_path: String) -> Result<PathBuf> {
    let root = data_dir.canonicalize().map_err(err)?;
    let path = Path::new(&backup_path);
    let relative = path
        .strip_prefix(data_dir)
        .or_else(|_| path.strip_prefix(&root))
        .unwrap_or(path);
    let invalid = "请选择数据目录或 backups 目录内的备份文件";
    let source = if let Ok(child) = relative.strip_prefix("backups") {
        resolve_confined_path(
            &data_dir.join("backups"),
            Some(child.to_str().ok_or(invalid)?.into()),
            "",
            true,
        )?
    } else {
        if relative
            .file_name()
            .is_none_or(|name| relative != Path::new(name))
        {
            return Err(invalid.into());
        }
        resolve_confined_path(data_dir, Some(backup_path), "", true)?
    };
    if source.is_file()
        && (source.parent() == Some(&root) || source.starts_with(root.join("backups")))
    {
        Ok(source)
    } else {
        Err(invalid.into())
    }
}
fn geometry_seq(app: &AppHandle) -> u64 {
    app.try_state::<Desktop>()
        .map(|s| s.geometry_seq.load(Ordering::SeqCst))
        .unwrap_or(0)
}
fn fit_current(w: &WebviewWindow) -> Result<()> {
    fit_window(w, &read_geometry(w)?)
}

#[tauri::command]
async fn data(
    app: AppHandle,
    state: State<'_, Desktop>,
    request: Request,
) -> Result<serde_json::Value> {
    let bootstrap = matches!(request, Request::Bootstrap);
    let response = if matches!(request, Request::SaveNote { .. }) {
        let trace = app.state::<Mutex<recall_trace::RecallTrace>>();
        recall_trace::trace_save(&trace, state.db.request(request)).await?
    } else {
        state.db.request(request).await?
    };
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
        capture_shortcut: c.capture_shortcut.clone(),
        capture_shortcut_error: c.capture_shortcut_error.clone(),
        autostart_error: c.autostart_error.clone(),
        data_path: state.data_path.clone(),
        sqlite_version: state.sqlite_version.clone(),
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
    state
        .pin_menu
        .lock()
        .map_err(err)?
        .set_checked(value)
        .map_err(err)?;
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
async fn set_capture_shortcut(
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
#[tauri::command]
fn open_external_url(url: String) -> Result<()> {
    external_url::open_http_url(&url)
}
#[tauri::command]
fn cancel_history_search(state: State<'_, Desktop>) -> Result<()> {
    state.db.cancel_history_search();
    Ok(())
}
#[tauri::command]
fn recall_trace_mark(app: AppHandle, id: u64, stage: String) -> Result<()> {
    let stage = match stage.as_str() {
        "editor_ready" => recall_trace::RecallStage::EditorReady,
        "first_input" => recall_trace::RecallStage::FirstInput,
        _ => return Err("未知的呼出追踪阶段".into()),
    };
    if let Ok(mut trace) = app.state::<Mutex<recall_trace::RecallTrace>>().lock() {
        trace.mark(id, stage);
    }
    Ok(())
}
#[tauri::command]
fn recall_trace_snapshot(app: AppHandle) -> Result<serde_json::Value> {
    let trace_state = app.state::<Mutex<recall_trace::RecallTrace>>();
    let trace = trace_state.lock().map_err(err)?;
    Ok(match trace.snapshot() {
        Some((id, timings)) => serde_json::json!({ "id": id, "timings": timings }),
        None => serde_json::Value::Null,
    })
}
#[tauri::command]
async fn capture_clipboard(app: AppHandle, state: State<'_, Desktop>) -> Result<serde_json::Value> {
    let clipped = capture::read_clipboard_text()?;
    let val = state
        .db
        .request(Request::AppendScratchpad { text: clipped })
        .await?;
    let _ = app.emit("scratchpad-appended", val.clone());
    Ok(val)
}
#[tauri::command]
async fn refresh_tray(
    app: AppHandle,
    state: State<'_, Desktop>,
    locale: Option<String>,
) -> Result<()> {
    let (effective_locale, pinned) = {
        let mut c = state.config.lock().map_err(err)?;
        if let Some(loc) = locale {
            c.locale = loc;
        }
        (c.locale.clone(), c.pinned)
    };
    let notes = state
        .db
        .request(Request::ListNotes {
            query: String::new(),
            deleted: false,
        })
        .await?;
    let recent: Vec<tray_menu::TrayRecentNote> = notes
        .as_array()
        .into_iter()
        .flatten()
        .take(5)
        .filter_map(|v| {
            Some(tray_menu::TrayRecentNote {
                id: v.get("id")?.as_str()?.to_string(),
                title: v.get("title")?.as_str()?.to_string(),
            })
        })
        .collect();
    let (menu, pin) = tray_menu::build_tray_menu(&app, &effective_locale, pinned, &recent)?;
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_menu(Some(menu)).map_err(err)?;
        *state.pin_menu.lock().map_err(err)? = pin;
    }
    Ok(())
}
#[tauri::command]
async fn hot_backup(
    state: State<'_, Desktop>,
    dest_path: Option<String>,
) -> Result<serde_json::Value> {
    let src = state.db.path().to_path_buf();
    let base = state.data_dir.join("backups");
    let report = tauri::async_runtime::spawn_blocking(move || {
        let dest = resolve_confined_path(
            &base,
            dest_path,
            &format!("jotmori-backup-{}.db", timestamp_suffix()),
            false,
        )?;
        maintenance::hot_backup_with_policy(
            &src,
            &dest,
            64,
            None,
            maintenance::ExistingFile::Refuse,
        )
    })
    .await
    .map_err(err)??;
    serde_json::to_value(report).map_err(err)
}
#[tauri::command]
async fn restore_backup(
    state: State<'_, Desktop>,
    backup_path: String,
    target_dir: Option<String>,
) -> Result<serde_json::Value> {
    let data_dir = state.data_dir.clone();
    let report = tauri::async_runtime::spawn_blocking(move || {
        let backup = backup_source(&data_dir, backup_path)?;
        let dest_dir = resolve_confined_path(
            &data_dir.join("restored"),
            target_dir,
            &format!("restore-{}", timestamp_suffix()),
            true,
        )?;
        maintenance::restore_backup_to_dir(&backup, &dest_dir)
    })
    .await
    .map_err(err)??;
    serde_json::to_value(report).map_err(err)
}
#[tauri::command]
async fn export_note_markdown(
    state: State<'_, Desktop>,
    note_id: String,
    dest_path: Option<String>,
) -> Result<serde_json::Value> {
    let src = state.db.path().to_path_buf();
    let base = state.data_dir.join("exports");
    let report = tauri::async_runtime::spawn_blocking(move || {
        let short: String = note_id
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(8)
            .collect();
        let dest = resolve_confined_path(
            &base,
            dest_path,
            &format!("note-{short}-{}.md", timestamp_suffix()),
            false,
        )?;
        let conn = notes_core::Store::open_readonly(&src)?;
        maintenance::export_note_markdown_with_policy(
            &conn,
            &note_id,
            &dest,
            maintenance::ExistingFile::Refuse,
        )
    })
    .await
    .map_err(err)??;
    serde_json::to_value(report).map_err(err)
}
#[tauri::command]
async fn export_all_zip(
    state: State<'_, Desktop>,
    include_deleted: bool,
    dest_path: Option<String>,
) -> Result<serde_json::Value> {
    let src = state.db.path().to_path_buf();
    let base = state.data_dir.join("exports");
    let report = tauri::async_runtime::spawn_blocking(move || {
        let dest = resolve_confined_path(
            &base,
            dest_path,
            &format!("jotmori-export-{}.zip", timestamp_suffix()),
            false,
        )?;
        let conn = notes_core::Store::open_readonly(&src)?;
        maintenance::export_all_zip_with_policy(
            &conn,
            &dest,
            include_deleted,
            maintenance::ExistingFile::Refuse,
        )
    })
    .await
    .map_err(err)??;
    serde_json::to_value(report).map_err(err)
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
                locale: "system".into(),
                font_size: 16,
                capture_shortcut: String::new(),
                scratchpad_id: String::new(),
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
        patch_windows_login_command(app_name)
    }
    #[cfg(target_os = "linux")]
    {
        patch_linux_login_command(app_name)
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
    show_with_instant(app, Instant::now())
}
fn show_with_instant(app: &AppHandle, received: Instant) -> Result<()> {
    let w = window(app)?;
    let id = {
        let trace_state = app.state::<Mutex<recall_trace::RecallTrace>>();
        let mut trace = trace_state.lock().map_err(err)?;
        trace.begin(received)
    };
    recall_trace::fast_show(&w, id, geometry_seq, fit_current)
}
fn trigger_capture_clipboard(app: &AppHandle) {
    let prev_fg = capture::capture_foreground_window();
    let was_focused = window(app)
        .ok()
        .and_then(|w| Some(w.is_visible().ok()? && w.is_focused().ok()?))
        .unwrap_or(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let clipped = match capture::read_clipboard_text() {
            Ok(text) if !text.trim().is_empty() => text,
            Ok(_) => {
                report(&app, "剪贴板中没有可追加的文本。");
                return;
            }
            Err(e) => {
                report(&app, format!("无法读取剪贴板：{e}"));
                return;
            }
        };
        let state = app.state::<Desktop>();
        match state
            .db
            .request(Request::AppendScratchpad { text: clipped })
            .await
        {
            Ok(val) => {
                let _ = app.emit("scratchpad-appended", val);
                if !was_focused {
                    #[cfg(windows)]
                    let own_hwnd = window(&app)
                        .ok()
                        .and_then(|w| w.hwnd().ok())
                        .map(|h| h.0 as usize);
                    #[cfg(not(windows))]
                    let own_hwnd = None;
                    let current_fg = capture::capture_foreground_window();
                    if capture::should_restore_foreground(prev_fg.hwnd, current_fg.hwnd, own_hwnd) {
                        capture::restore_foreground_window(&prev_fg);
                    }
                }
            }
            Err(e) => {
                report(&app, format!("速记写入失败：{e}"));
            }
        }
    });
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
                })
                .build(),
        )
        .setup(|app| {
            let data_dir = app.path().app_local_data_dir()?;
            let path = data_dir.join("notes.db");
            let db = Database::new(path.clone());
            let settings_res = tauri::async_runtime::block_on(db.call(|s| s.settings()));
            let geometry_res = tauri::async_runtime::block_on(db.call(|s| s.geometry()));
            let sqlite_version = tauri::async_runtime::block_on(db.call(|s| s.sqlite_version()))
                .unwrap_or_else(|_| {
                    let (maj, min, pat) = notes_core::sqlite_version_tuple();
                    format!("{maj}.{min}.{pat}")
                });
            let (settings, geometry, policy, startup_notice) =
                resolve_startup_state(settings_res, geometry_res);
            let recent: Vec<tray_menu::TrayRecentNote> =
                tauri::async_runtime::block_on(db.request(Request::ListNotes {
                    query: String::new(),
                    deleted: false,
                }))
                .ok()
                .and_then(|v| {
                    v.as_array().map(|arr| {
                        arr.iter()
                            .take(5)
                            .filter_map(|item| {
                                Some(tray_menu::TrayRecentNote {
                                    id: item.get("id")?.as_str()?.to_string(),
                                    title: item.get("title")?.as_str()?.to_string(),
                                })
                            })
                            .collect()
                    })
                })
                .unwrap_or_default();
            let (menu, pin_menu) = tray_menu::build_tray_menu(
                app.handle(),
                &settings.locale,
                settings.pinned,
                &recent,
            )
            .map_err(std::io::Error::other)?;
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
            let (capture_registered, capture_shortcut_error) =
                if settings.capture_shortcut.trim().is_empty() {
                    (None, None)
                } else {
                    match settings.capture_shortcut.parse::<Shortcut>() {
                        Ok(s) if registered != Some(s) => match app.global_shortcut().register(s) {
                            Ok(()) => (Some(s), None),
                            Err(_) => (
                                None,
                                Some(format!(
                                    "速记快捷键 {} 已被占用，请在设置中更换。",
                                    settings.capture_shortcut
                                )),
                            ),
                        },
                        _ => (None, Some("保存的速记快捷键无效或与主快捷键冲突。".into())),
                    }
                };
            let autostart_error = match policy {
                StartupAutostartPolicy::Apply(enable) => {
                    apply_autostart(app.handle(), enable).err()
                }
                StartupAutostartPolicy::PreserveExisting(msg) => Some(msg),
            };
            app.manage(Mutex::new(recall_trace::RecallTrace::default()));
            app.manage(Mutex::new(recall_trace::GeometryGuard::default()));
            app.manage(Desktop {
                db,
                config: Mutex::new(Config {
                    pinned: settings.pinned,
                    shortcut: settings.shortcut,
                    registered,
                    shortcut_error,
                    capture_shortcut: settings.capture_shortcut,
                    capture_registered,
                    capture_shortcut_error,
                    autostart: settings.autostart,
                    autostart_error,
                    locale: settings.locale,
                }),
                settings_lock: tauri::async_runtime::Mutex::new(()),
                pin_menu: Mutex::new(pin_menu),
                boot_ready: AtomicBool::new(false),
                startup_notice,
                lifecycle_pending: AtomicBool::new(false),
                exit_allowed: AtomicBool::new(false),
                hotkey_down: AtomicBool::new(false),
                capture_hotkey_down: AtomicBool::new(false),
                geometry_seq: AtomicU64::new(0),
                data_path: path.to_string_lossy().into(),
                data_dir,
                sqlite_version,
            });
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().ok_or("missing app icon")?.clone())
                .tooltip("Jotmori · 随手记")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    if let Some(note_id) = tray_menu::recent_note_id(id) {
                        let _ = show(app);
                        let _ = app.emit("tray-open-note", note_id.to_string());
                        return;
                    }
                    match id {
                        tray_menu::MENU_OPEN => {
                            if let Err(e) = show(app) {
                                report(app, e);
                            }
                        }
                        tray_menu::MENU_NEW_NOTE => {
                            if let Err(e) = show(app) {
                                report(app, e);
                            }
                            let _ = app.emit("tray-new-note", ());
                        }
                        tray_menu::MENU_CAPTURE_CLIPBOARD => trigger_capture_clipboard(app),
                        tray_menu::MENU_QUIT => request_lifecycle(app, "quit"),
                        tray_menu::MENU_PIN => {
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
                    }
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
            windows_dwm::apply_window_style(&w);
            w.set_always_on_top(settings.pinned)?;
            if let Some(g) = geometry {
                w.set_size(tauri::LogicalSize::new(g.width, g.height))?;
                w.set_position(tauri::PhysicalPosition::new(g.x, g.y))?;
                let _ = recall_trace::fit_if_needed(&w, geometry_seq, fit_current);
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
            set_capture_shortcut,
            set_autostart,
            window_action,
            open_external_url,
            cancel_history_search,
            recall_trace_mark,
            recall_trace_snapshot,
            capture_clipboard,
            refresh_tray,
            hot_backup,
            restore_backup,
            export_note_markdown,
            export_all_zip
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

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "jotmori-w3-{}-{}",
                std::process::id(),
                timestamp_suffix()
            ));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn destinations_accept_only_new_files_under_the_selected_root() {
        let dir = TestDir::new();
        let base = dir.0.join("exports");
        let resolve = |p, allow| resolve_confined_path(&base, p, "default.md", allow);
        for p in [None, Some(String::new()), Some("  ".into())] {
            assert_eq!(resolve(p, false).unwrap(), base.join("default.md"));
        }
        let nested = base.join("nested").join("new.md");
        assert_eq!(
            resolve(Some("nested/new.md".into()), false).unwrap(),
            nested
        );
        assert_eq!(
            resolve(Some(nested.to_str().unwrap().into()), false).unwrap(),
            nested
        );
        for bad in [
            base.clone(),
            dir.0.join("exports-extra/new.md"),
            base.join("nested/../new.md"),
        ] {
            assert!(resolve(Some(bad.to_str().unwrap().into()), false).is_err());
        }
        fs::create_dir(&base).unwrap();
        fs::write(base.join("used.md"), b"keep").unwrap();
        assert!(resolve(Some("used.md".into()), false).is_err());
        assert_eq!(
            resolve(Some("used.md".into()), true).unwrap(),
            base.join("used.md")
        );
    }

    #[test]
    fn windows_destination_components_identify_ordinary_files() {
        for bad in [
            ".. ",
            "C:relative",
            "a.db:stream",
            "Con.txt",
            "COM¹.log",
            "LPT9",
            "ends.",
        ] {
            assert!(!valid_windows_component(bad.as_ref()), "{bad}");
        }
        for good in ["my note.md", "console.md", "备份.db"] {
            assert!(valid_windows_component(good.as_ref()), "{good}");
        }
    }

    #[test]
    fn restore_accepts_regular_backup_files_and_unused_slots_in_restored() {
        let dir = TestDir::new();
        let nested = dir.0.join("backups/sub");
        fs::create_dir_all(&nested).unwrap();
        let local = dir.0.join("notes.db.v1.bak");
        let backup = nested.join("copy.db");
        for file in [&local, &backup] {
            fs::write(file, b"copy").unwrap();
            assert_eq!(
                &backup_source(&dir.0, file.to_str().unwrap().into()).unwrap(),
                file
            );
        }
        assert_eq!(
            backup_source(&dir.0, "notes.db.v1.bak".into()).unwrap(),
            local
        );
        assert_eq!(
            backup_source(&dir.0, "backups/sub/copy.db".into()).unwrap(),
            backup
        );
        let restored = dir.0.join("restored");
        fs::create_dir_all(restored.join("empty")).unwrap();
        fs::write(restored.join("other.db"), b"other").unwrap();
        for bad in [
            "",
            "missing",
            "backups/sub",
            "backups/../notes.db.v1.bak",
            "restored/other.db",
        ] {
            assert!(backup_source(&dir.0, bad.into()).is_err(), "{bad}");
        }
        assert_eq!(
            resolve_confined_path(&restored, Some("empty".into()), "", true).unwrap(),
            restored.join("empty")
        );
        assert!(
            resolve_confined_path(&restored, Some(backup.to_str().unwrap().into()), "", true)
                .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn confined_paths_reject_redirected_roots_parents_files_and_dangling_links() {
        use std::os::unix::fs::symlink;
        let data = TestDir::new();
        let outside = TestDir::new();
        let base = data.0.join("backups");
        symlink(&outside.0, &base).unwrap();
        assert!(resolve_confined_path(&base, None, "new", false).is_err());
        fs::remove_file(&base).unwrap();
        fs::create_dir(&base).unwrap();
        fs::write(outside.0.join("old"), b"outside").unwrap();
        symlink(&outside.0, base.join("link")).unwrap();
        symlink(outside.0.join("old"), base.join("file")).unwrap();
        symlink(outside.0.join("absent"), base.join("dangling")).unwrap();
        for name in ["link/new/sub/file", "file", "dangling"] {
            for allow in [false, true] {
                assert!(
                    resolve_confined_path(&base, Some(name.into()), "", allow).is_err(),
                    "{name}"
                );
            }
        }
        assert!(backup_source(&data.0, "backups/link/old".into()).is_err());
        assert!(!outside.0.join("new").exists());
        assert_eq!(fs::read(outside.0.join("old")).unwrap(), b"outside");
    }

    #[test]
    fn concurrent_timestamp_suffixes_are_unique() {
        let suffixes = std::thread::scope(|s| {
            let handles: Vec<_> = (0..4)
                .map(|_| s.spawn(|| (0..100).map(|_| timestamp_suffix()).collect::<Vec<_>>()))
                .collect();
            handles
                .into_iter()
                .flat_map(|h| h.join().unwrap())
                .collect::<std::collections::HashSet<_>>()
        });
        assert_eq!(suffixes.len(), 400);
        for suffix in suffixes {
            let (ms, seq) = suffix.split_once('-').unwrap();
            assert!(ms.parse::<u128>().unwrap() >= 1_000_000_000_000);
            seq.parse::<u64>().unwrap();
        }
    }

    #[test]
    fn clipboard_restore_respects_the_current_foreground_owner() {
        use capture::should_restore_foreground;
        let (previous, own, other) = (Some(1), Some(2), Some(3));
        for current in [None, previous, own] {
            assert!(should_restore_foreground(previous, current, own));
        }
        assert!(!should_restore_foreground(previous, other, own));
        assert!(!should_restore_foreground(previous, other, None));
        assert!(should_restore_foreground(previous, None, None));
        assert!(should_restore_foreground(previous, previous, None));
        for current in [None, previous, own, other] {
            assert!(!should_restore_foreground(None, current, own));
        }
    }

    #[test]
    fn only_a_confirmed_save_marks_the_recall_active_before_dispatch() {
        use recall_trace::{trace_save, RecallTrace};
        use serde_json::json;
        let trace = Mutex::new(RecallTrace::default());
        let begin = || trace.lock().unwrap().begin(Instant::now());
        let committed = || trace.lock().unwrap().snapshot().unwrap().1.sqlite_commit_ms;
        tauri::async_runtime::block_on(async {
            for _ in 0..2 {
                trace_save(&trace, async {
                    begin(); // A recall starts while this save is in flight.
                    Ok(json!({"committed": true}))
                })
                .await
                .unwrap();
                assert!(committed().is_none());
            }
            for reply in [
                json!({"committed": false}),
                json!({"committed": "true"}),
                json!({}),
            ] {
                assert_eq!(
                    trace_save(&trace, async { Ok(reply.clone()) })
                        .await
                        .unwrap(),
                    reply
                );
                assert!(committed().is_none());
            }
            assert!(trace_save(&trace, async { Err("failed".into()) })
                .await
                .is_err());
            assert!(committed().is_none());
            trace_save(&trace, async { Ok(json!({"committed": true})) })
                .await
                .unwrap();
            assert!(committed().is_some());
        });
    }

    fn saved_settings(autostart: bool) -> Settings {
        Settings {
            theme: "dark".into(),
            shortcut: "Ctrl+Shift+J".into(),
            pinned: true,
            autostart,
            active_id: "last-note".into(),
            locale: "system".into(),
            font_size: 16,
            capture_shortcut: String::new(),
            scratchpad_id: String::new(),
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
