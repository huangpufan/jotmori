mod autostart;
mod capture;
mod commands;
mod external_url;
mod paths;
mod recall_trace;
mod shortcuts;
mod tray_menu;
mod window_state;
mod windows_dwm;
#[cfg(windows)]
mod windows_memory;

use autostart::{
    apply_autostart, launched_by_autostart, resolve_startup_state, StartupAutostartPolicy,
    AUTOSTART_FLAG,
};
use notes_core::Database;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{
    menu::CheckMenuItem,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};
use tauri_plugin_global_shortcut::Shortcut;
use window_state::{fit_current, geometry_seq, report, request_lifecycle, show};

type Result<T> = std::result::Result<T, String>;
enum PendingTrayAction {
    NewNote,
    OpenNote(String),
}

struct Desktop {
    db: Database,
    config: Mutex<Config>,
    settings_lock: tauri::async_runtime::Mutex<()>,
    pin_menu: Mutex<CheckMenuItem<tauri::Wry>>,
    boot_ready: AtomicBool,
    pending_tray_action: Mutex<Option<PendingTrayAction>>,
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

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn record_startup_diagnostic(data_dir: &Path, stage: &str, category: &str) {
    use std::{
        fs::OpenOptions,
        io::{Seek, SeekFrom, Write},
        time::{SystemTime, UNIX_EPOCH},
    };
    const MAX_BYTES: u64 = 8192;
    let stage = match stage {
        "tray-menu" | "tray-icon" | "window" => stage,
        _ => "unknown",
    };
    let category = match category {
        "create" | "missing" | "configure" | "show" => category,
        _ => "unknown",
    };
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let line = format!(
        "{timestamp} | {} | {stage} | {category}\n",
        env!("CARGO_PKG_VERSION")
    );
    let path = data_dir.join("startup-diag.log");
    // A Windows append-only handle cannot truncate a full log. Setup has one writer.
    if let Ok(mut out) = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
    {
        if let Ok(length) = out.seek(SeekFrom::End(0)) {
            if length.saturating_add(line.len() as u64) > MAX_BYTES
                && (out.set_len(0).is_err() || out.rewind().is_err())
            {
                return;
            }
            let _ = out.write_all(line.as_bytes());
        }
    }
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
                .with_handler(shortcuts::handle_shortcut)
                .build(),
        )
        .setup(|app| {
            let data_dir = app.path().app_local_data_dir()?;
            let path = data_dir.join("notes.db");
            let db = Database::new(path.clone());
            let (settings_res, geometry_res) =
                tauri::async_runtime::block_on(db.call(|s| Ok((s.settings(), s.geometry()))))
                    .unwrap_or_else(|e| (Err(e.clone()), Err(e)));
            let (major, minor, patch) = notes_core::sqlite_version_tuple();
            let sqlite_version = format!("{major}.{minor}.{patch}");
            let diagnose = |stage, category| record_startup_diagnostic(&data_dir, stage, category);
            let (settings, geometry, policy, startup_notice) =
                resolve_startup_state(settings_res, geometry_res);
            let (menu, pin_menu) =
                tray_menu::build_tray_menu(app.handle(), &settings.locale, settings.pinned, &[])
                    .inspect_err(|_| diagnose("tray-menu", "create"))
                    .map_err(std::io::Error::other)?;
            let (registered, shortcut_error) =
                shortcuts::register_main(app.handle(), &settings.shortcut);
            let (capture_registered, capture_shortcut_error) =
                shortcuts::register_capture(app.handle(), &settings.capture_shortcut, registered);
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
                pending_tray_action: Mutex::new(None),
                startup_notice,
                lifecycle_pending: AtomicBool::new(false),
                exit_allowed: AtomicBool::new(false),
                hotkey_down: AtomicBool::new(false),
                capture_hotkey_down: AtomicBool::new(false),
                geometry_seq: AtomicU64::new(0),
                data_path: path.to_string_lossy().into(),
                data_dir: data_dir.clone(),
                sqlite_version,
            });
            TrayIconBuilder::with_id("main-tray")
                .icon(
                    app.default_window_icon()
                        .ok_or("missing app icon")
                        .inspect_err(|_| diagnose("tray-icon", "missing"))?
                        .clone(),
                )
                .tooltip("Jotmori · 随手记")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(commands::on_tray_menu_event)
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
                .build(app)
                .inspect_err(|_| diagnose("tray-icon", "create"))?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) =
                    commands::refresh_tray(handle.clone(), handle.state::<Desktop>(), None).await
                {
                    use tauri::Emitter;
                    let _ = handle.emit("desktop-error", e);
                }
            });
            let w = app
                .get_webview_window("main")
                .ok_or("missing window")
                .inspect_err(|_| diagnose("window", "missing"))?;
            windows_dwm::apply_window_style(&w);
            let dark = match settings.theme.as_str() {
                "dark" => true,
                "light" => false,
                _ => matches!(w.theme(), Ok(tauri::Theme::Dark)),
            };
            windows_dwm::apply_theme_chrome(&w, dark);
            w.set_always_on_top(settings.pinned)
                .inspect_err(|_| diagnose("window", "configure"))?;
            if let Some(g) = geometry {
                w.set_position(tauri::PhysicalPosition::new(g.x, g.y))
                    .inspect_err(|_| diagnose("window", "configure"))?;
                w.set_size(tauri::LogicalSize::new(g.width, g.height))
                    .inspect_err(|_| diagnose("window", "configure"))?;
                let _ = recall_trace::fit_if_needed(&w, geometry_seq, fit_current);
            }
            // Manual launches open the note. Login launches stay in the tray until summoned.
            if !launched_by_autostart(std::env::args()) {
                show(app.handle()).inspect_err(|_| diagnose("window", "show"))?;
            }
            Ok(())
        })
        .on_window_event(window_state::on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::data,
            commands::desktop_info,
            commands::set_window_theme,
            #[cfg(windows)]
            windows_memory::set_memory_idle,
            window_state::set_pinned,
            shortcuts::set_shortcut,
            shortcuts::set_capture_shortcut,
            autostart::set_autostart,
            window_state::window_action,
            commands::open_external_url,
            commands::cancel_history_search,
            commands::recall_trace_mark,
            commands::recall_trace_snapshot,
            commands::capture_clipboard,
            commands::refresh_tray,
            commands::hot_backup,
            commands::list_backups,
            commands::run_auto_backup,
            commands::restore_backup,
            commands::export_note_markdown,
            commands::export_all_zip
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
mod startup_tests {
    use super::*;
    #[test]
    fn diagnostic_caps_file_and_accepts_only_fixed_labels() {
        let dir = std::env::temp_dir().join(format!(
            "jotmori-diag-{}-{}",
            std::process::id(),
            paths::timestamp_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("startup-diag.log");
        std::fs::write(&path, vec![b'x'; 8190]).unwrap();
        record_startup_diagnostic(
            &dir,
            "https://private.example/clipboard",
            "/home/user/my note\n",
        );
        record_startup_diagnostic(&dir, "window", "configure");
        let log = std::fs::read_to_string(path).unwrap();
        assert!(log.len() <= 8192);
        let mut lines = log.lines();
        for suffix in ["unknown | unknown", "window | configure"] {
            let line = lines.next().unwrap();
            let (timestamp, labels) = line.split_once(" | ").unwrap();
            timestamp.parse::<u64>().unwrap();
            assert_eq!(labels, format!("{} | {suffix}", env!("CARGO_PKG_VERSION")));
        }
        assert!(lines.next().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
