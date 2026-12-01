use super::{
    capture,
    err,
    external_url,
    paths::{backup_source, resolve_confined_path, timestamp_suffix},
    recall_trace,
    tray_menu,
    window_state::{report, request_lifecycle, set_pinned, show, window},
    Desktop,
    DesktopInfo,
    Result,
};
use notes_core::{maintenance, Database, Request};
use std::sync::{atomic::Ordering, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[tauri::command]
pub(super) async fn data(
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
pub(super) fn desktop_info(state: State<'_, Desktop>) -> Result<DesktopInfo> {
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
pub(super) fn open_external_url(url: String) -> Result<()> {
    external_url::open_http_url(&url)
}
#[tauri::command]
pub(super) fn cancel_history_search(state: State<'_, Desktop>) -> Result<()> {
    state.db.cancel_history_search();
    Ok(())
}
#[tauri::command]
pub(super) fn recall_trace_mark(app: AppHandle, id: u64, stage: String) -> Result<()> {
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
pub(super) fn recall_trace_snapshot(app: AppHandle) -> Result<serde_json::Value> {
    let trace_state = app.state::<Mutex<recall_trace::RecallTrace>>();
    let trace = trace_state.lock().map_err(err)?;
    Ok(match trace.snapshot() {
        Some((id, timings)) => serde_json::json!({ "id": id, "timings": timings }),
        None => serde_json::Value::Null,
    })
}
#[tauri::command]
pub(super) async fn capture_clipboard(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<serde_json::Value> {
    let clipped = capture::read_clipboard_text()?;
    let val = state
        .db
        .request(Request::AppendScratchpad { text: clipped })
        .await?;
    let _ = app.emit("scratchpad-appended", val.clone());
    Ok(val)
}
#[tauri::command]
pub(super) async fn refresh_tray(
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
pub(super) async fn hot_backup(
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
pub(super) async fn restore_backup(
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
pub(super) async fn export_note_markdown(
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
pub(super) async fn export_all_zip(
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

pub(super) fn trigger_capture_clipboard(app: &AppHandle) {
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

pub(super) fn recent_tray_notes(db: &Database) -> Vec<tray_menu::TrayRecentNote> {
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
    .unwrap_or_default()
}

pub(super) fn on_tray_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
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
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Instant;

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
}
