use super::{
    capture, err, external_url,
    paths::{backup_source, resolve_confined_path, timestamp_suffix},
    recall_trace, tray_menu,
    window_state::{report, request_lifecycle, show, toggle_pinned, window},
    Desktop, DesktopInfo, PendingTrayAction, Result,
};
use notes_core::{maintenance, Database, Request};
use std::sync::{atomic::Ordering, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[tauri::command]
pub(super) fn set_window_theme(window: tauri::WebviewWindow, dark: bool) {
    super::windows_dwm::apply_theme_chrome(&window, dark);
}

fn validate_desktop_request(request: &Request) -> Result<()> {
    match request {
        Request::SaveNote {
            base_revision: None,
            ..
        } => Err("修订冲突：缺少基线修订，请保留本地草稿后重试".into()),
        Request::PurgeNote {
            expected_deleted_at: None,
            ..
        }
        | Request::EmptyTrash {
            expected_tokens: None,
            ..
        } => Err("回收站内容已更改，请重新确认".into()),
        Request::EmptyTrash {
            expected_ids,
            expected_tokens: Some(tokens),
        } => maintenance::validate_trash_tokens(expected_ids, tokens),
        _ => Ok(()),
    }
}

#[tauri::command]
pub(super) async fn data(
    app: AppHandle,
    state: State<'_, Desktop>,
    request: Request,
) -> Result<serde_json::Value> {
    validate_desktop_request(&request)?;
    let bootstrap = match &request {
        Request::Bootstrap { include_notes } => Some(*include_notes),
        _ => None,
    };
    let mut response = if matches!(request, Request::SaveNote { .. }) {
        let trace = app.state::<Mutex<recall_trace::RecallTrace>>();
        recall_trace::trace_save(&trace, state.db.request(request)).await?
    } else {
        state.db.request(request).await?
    };
    if let Some(include_notes) = bootstrap {
        // The listeners exist now, but editor navigation ignores events until boot returns.
        // Apply an early action once on the writer and deliver its active note in Bootstrap.
        let first_boot = loop {
            let action = {
                let mut slot = state.pending_tray_action.lock().map_err(err)?;
                match slot.take() {
                    Some(action) => action,
                    None => break !state.boot_ready.swap(true, Ordering::SeqCst),
                }
            };
            let applied = state
                .db
                .call(move |store| {
                    match action {
                        PendingTrayAction::NewNote => {
                            store.create()?;
                        }
                        PendingTrayAction::OpenNote(id) => {
                            store.dispatch(Request::SetActive { id })?;
                        }
                    }
                    store.dispatch(Request::Bootstrap { include_notes })
                })
                .await;
            match applied {
                Ok(updated) => {
                    if let Some(id) = updated["active"]["id"].as_str() {
                        let _ = app.emit("tray-open-note", id);
                    }
                    response = updated;
                }
                Err(e) => {
                    let _ = app.emit("desktop-error", e);
                }
            }
        };
        if first_boot {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    if let Err(error) = run_auto_backup(app.state::<Desktop>()).await {
                        let _ = app.emit("desktop-error", error);
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                }
            });
        }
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
    append_clipboard(app, state, capture::clipboard_sequence()).await
}

async fn append_clipboard(
    app: AppHandle,
    state: State<'_, Desktop>,
    sequence: Option<u32>,
) -> Result<serde_json::Value> {
    let clipped = tauri::async_runtime::spawn_blocking(move || {
        capture::read_clipboard_text_for_sequence(sequence)
    })
    .await
    .map_err(err)?
    .map_err(|e| format!("无法读取剪贴板：{e}"))?;
    let val = state
        .db
        .request(Request::AppendScratchpad { text: clipped })
        .await?;
    let _ = app.emit("scratchpad-appended", val.clone());
    if let Err(e) = refresh_tray(app.clone(), state, None).await {
        let _ = app.emit("desktop-error", format!("速记已保存，无法刷新托盘：{e}"));
    }
    Ok(val)
}
#[tauri::command]
pub(super) async fn refresh_tray(
    app: AppHandle,
    state: State<'_, Desktop>,
    locale: Option<String>,
) -> Result<()> {
    let _guard = state.settings_lock.lock().await;
    let (effective_locale, pinned) = {
        let mut c = state.config.lock().map_err(err)?;
        if let Some(loc) = locale {
            c.locale = loc;
        }
        (c.locale.clone(), c.pinned)
    };
    let recent = recent_tray_notes(&state.db).await?;
    let (menu, pin) = tray_menu::build_tray_menu(&app, &effective_locale, pinned, &recent)?;
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_menu(Some(menu)).map_err(err)?;
        *state.pin_menu.lock().map_err(err)? = pin;
    }
    Ok(())
}
#[tauri::command]
pub(super) async fn list_backups(
    state: State<'_, Desktop>,
) -> Result<Vec<maintenance::BackupEntry>> {
    let dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || maintenance::list_backups(&dir))
        .await
        .map_err(err)?
}

#[tauri::command]
pub(super) async fn run_auto_backup(
    state: State<'_, Desktop>,
) -> Result<Option<maintenance::BackupReport>> {
    let src = state.db.path().to_path_buf();
    let root = state.data_dir.join("backups");
    tauri::async_runtime::spawn_blocking(move || maintenance::run_rolling_backup(&src, &root, 7, 4))
        .await
        .map_err(err)?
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
        let data = src
            .parent()
            .ok_or("缺少数据目录")?
            .canonicalize()
            .map_err(err)?;
        // The resolver already anchored the first component (backups) in data.
        let relative = dest.strip_prefix(data).map_err(err)?;
        if relative
            .components()
            .nth(1)
            .is_some_and(|c| c.as_os_str().eq_ignore_ascii_case("auto"))
        {
            return Err("auto 目录保留给自动备份".into());
        }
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
    let sequence = capture::clipboard_sequence();
    let prev_fg = capture::capture_foreground_window();
    let was_focused = window(app)
        .ok()
        .and_then(|w| Some(w.is_visible().ok()? && w.is_focused().ok()?))
        .unwrap_or(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match append_clipboard(app.clone(), app.state::<Desktop>(), sequence).await {
            Ok(_) => {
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
                report(&app, format!("剪贴板速记失败：{e}"));
            }
        }
    });
}

pub(super) async fn recent_tray_notes(db: &Database) -> Result<Vec<tray_menu::TrayRecentNote>> {
    Ok(db
        .recent_tray_notes(5)
        .await?
        .into_iter()
        .map(|(id, title)| tray_menu::TrayRecentNote { id, title })
        .collect())
}

fn tray_note_action(app: &AppHandle, action: PendingTrayAction) -> Result<()> {
    let state = app.state::<Desktop>();
    {
        let mut slot = state.pending_tray_action.lock().map_err(err)?;
        if !state.boot_ready.load(Ordering::SeqCst) {
            *slot = Some(action);
            drop(slot);
            return show(app);
        }
    }
    show(app)?;
    match action {
        PendingTrayAction::NewNote => app.emit("tray-new-note", ()),
        PendingTrayAction::OpenNote(id) => app.emit("tray-open-note", id),
    }
    .map_err(err)
}

pub(super) fn on_tray_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let id = event.id.as_ref();
    if let Some(note_id) = tray_menu::recent_note_id(id) {
        if let Err(e) = tray_note_action(app, PendingTrayAction::OpenNote(note_id.to_owned())) {
            report(app, e);
        }
        return;
    }
    match id {
        tray_menu::MENU_OPEN => {
            if let Err(e) = show(app) {
                report(app, e);
            }
        }
        tray_menu::MENU_NEW_NOTE => {
            if let Err(e) = tray_note_action(app, PendingTrayAction::NewNote) {
                report(app, e);
            }
        }
        tray_menu::MENU_CAPTURE_CLIPBOARD => trigger_capture_clipboard(app),
        tray_menu::MENU_QUIT => request_lifecycle(app, "quit"),
        tray_menu::MENU_PIN => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<Desktop>();
                if let Err(e) = toggle_pinned(&app, &state).await {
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
    fn desktop_requests_require_save_and_trash_ancestry() {
        use serde_json::json;
        let check = |v| validate_desktop_request(&serde_json::from_value(v).unwrap());
        let mut save = json!({"type":"save_note","id":"a","content":"","revision":1,
            "selection_start":0,"selection_end":0});
        assert_eq!(
            check(save.clone()).unwrap_err(),
            "修订冲突：缺少基线修订，请保留本地草稿后重试"
        );
        save["base_revision"] = json!(0);
        check(save).unwrap();
        let token = json!({"id":"a","deleted_at":2});
        for request in [
            json!({"type":"purge_note","id":"a"}),
            json!({"type":"empty_trash","expected_ids":[]}),
            json!({"type":"empty_trash","expected_ids":[],"expected_tokens":[token]}),
            json!({"type":"empty_trash","expected_ids":["b"],"expected_tokens":[token]}),
            json!({"type":"empty_trash","expected_ids":["a","a"],"expected_tokens":[token,token]}),
        ] {
            assert_eq!(check(request).unwrap_err(), "回收站内容已更改，请重新确认");
        }
        check(json!({"type":"purge_note","id":"a","expected_deleted_at":2})).unwrap();
        check(json!({"type":"empty_trash","expected_ids":["a"],"expected_tokens":[token]}))
            .unwrap();
        check(json!({"type":"empty_trash","expected_ids":[],"expected_tokens":[]})).unwrap();
        check(json!({"type":"bootstrap"})).unwrap();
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
}
