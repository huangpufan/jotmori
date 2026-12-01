use super::{err, recall_trace, Desktop, Result};
use notes_core::{
    geometry::{fit, WorkArea},
    Geometry,
};
use std::{
    sync::{atomic::Ordering, Mutex},
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub(super) fn window(app: &AppHandle) -> Result<WebviewWindow> {
    app.get_webview_window("main")
        .ok_or("便签窗口不可用".into())
}

pub(super) fn geometry_seq(app: &AppHandle) -> u64 {
    app.try_state::<Desktop>()
        .map(|s| s.geometry_seq.load(Ordering::SeqCst))
        .unwrap_or(0)
}
pub(super) fn fit_current(w: &WebviewWindow) -> Result<()> {
    fit_window(w, &read_geometry(w)?)
}

#[tauri::command]
pub(super) async fn set_pinned(
    app: AppHandle,
    state: State<'_, Desktop>,
    value: bool,
) -> Result<bool> {
    update_pinned(&app, &state, Some(value)).await
}

pub(super) async fn toggle_pinned(app: &AppHandle, state: &Desktop) -> Result<bool> {
    update_pinned(app, state, None).await
}

async fn update_pinned(app: &AppHandle, state: &Desktop, requested: Option<bool>) -> Result<bool> {
    let _guard = state.settings_lock.lock().await;
    let old = state.config.lock().map_err(err)?.pinned;
    let value = requested.unwrap_or(!old);
    let set_check = |checked| {
        state
            .pin_menu
            .lock()
            .map_err(err)?
            .set_checked(checked)
            .map_err(err)
    };
    let w = window(app)?;
    if let Err(e) = w.set_always_on_top(value) {
        set_check(old)?;
        return Err(err(e));
    }
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("pinned", if value { "true" } else { "false" }))
        .await
    {
        let restore_window = w.set_always_on_top(old);
        let restore_menu = set_check(old);
        if let Err(rollback) = restore_window.map_err(err).and(restore_menu) {
            return Err(format!("{e}；无法恢复置顶状态：{rollback}"));
        }
        return Err(e);
    }
    state.config.lock().map_err(err)?.pinned = value;
    set_check(value)?;
    app.emit("pinned-changed", value).map_err(err)?;
    Ok(value)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum WindowAction {
    Hide,
    Quit,
    #[serde(alias = "quit_without_session")]
    ForceQuit,
    Show,
    Drag,
    Cancel,
}
#[tauri::command]
pub(super) async fn window_action(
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
            let result = match persist_geometry(&app).await {
                Ok(()) if matches!(action, WindowAction::Quit) => {
                    allow_exit(&app, &state);
                    Ok(())
                }
                Ok(()) => window(&app).and_then(|w| w.hide().map_err(err)),
                Err(error) => Err(error),
            };
            state.lifecycle_pending.store(false, Ordering::SeqCst);
            result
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
    if geometry.x != target.x || geometry.y != target.y {
        w.set_position(tauri::PhysicalPosition::new(target.x, target.y))
            .map_err(err)?;
    }
    if (geometry.width - target.width).abs() > 0.5 || (geometry.height - target.height).abs() > 0.5
    {
        w.set_size(tauri::LogicalSize::new(target.width, target.height))
            .map_err(err)?;
    }
    Ok(())
}
async fn persist_geometry(app: &AppHandle) -> Result<()> {
    let w = window(app)?;
    if !w.is_visible().map_err(err)? || w.is_minimized().map_err(err)? {
        return Ok(());
    }
    let g = read_geometry(&w)?;
    app.state::<Desktop>()
        .db
        .call(move |s| s.set_geometry(&g))
        .await
}
pub(super) fn show(app: &AppHandle) -> Result<()> {
    show_with_instant(app, Instant::now())
}
pub(super) fn show_with_instant(app: &AppHandle, received: Instant) -> Result<()> {
    let w = window(app)?;
    let id = {
        let trace_state = app.state::<Mutex<recall_trace::RecallTrace>>();
        let mut trace = trace_state.lock().map_err(err)?;
        trace.begin(received)
    };
    recall_trace::fast_show(&w, id, geometry_seq, fit_current)
}

pub(super) fn report(app: &AppHandle, message: impl std::fmt::Display) {
    // Errors contain no note bodies. Keep the window available for recovery.
    let _ = show(app);
    let _ = app.emit("desktop-error", message.to_string());
}
fn allow_exit(app: &AppHandle, state: &Desktop) {
    state.exit_allowed.store(true, Ordering::SeqCst);
    state.lifecycle_pending.store(false, Ordering::SeqCst);
    app.exit(0);
}
pub(super) fn request_lifecycle(app: &AppHandle, action: &str) {
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    // The editor can receive a note only after bootstrap succeeds.
    if !state.boot_ready.load(Ordering::SeqCst) {
        if action == "quit" {
            allow_exit(app, &state);
        }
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
        state.lifecycle_pending.store(false, Ordering::SeqCst);
        report(app, e);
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
        if geometry_seq(&app) != seq {
            return;
        }
        let Ok(w) = window(&app) else { return };
        let main = w.clone();
        let result = w.run_on_main_thread(move || {
            if let Err(e) = save_settled_geometry(&main, seq) {
                let _ = main.emit("desktop-error", e);
            }
        });
        if let Err(e) = result {
            let _ = app.emit("desktop-error", e.to_string());
        }
    });
}

// Read and fit on the UI thread so another drag or hide cannot interleave.
fn save_settled_geometry(w: &WebviewWindow, seq: u64) -> Result<()> {
    let app = w.app_handle();
    if geometry_seq(app) != seq
        || !w.is_visible().unwrap_or(false)
        || w.is_minimized().map_err(err)?
    {
        return Ok(());
    }
    recall_trace::fit_if_needed(w, geometry_seq, fit_current)?;
    let geometry = read_geometry(w)?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        if state.geometry_seq.load(Ordering::SeqCst) == seq {
            if let Err(e) = state.db.call(move |s| s.set_geometry(&geometry)).await {
                let _ = app.emit("desktop-error", e);
            }
        }
    });
    Ok(())
}

pub(super) fn on_window_event(w: &tauri::Window, event: &tauri::WindowEvent) {
    match event {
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_failure_quit_actions_deserialize() {
        for action in [r#""force_quit""#, r#""quit_without_session""#] {
            assert!(matches!(
                serde_json::from_str::<WindowAction>(action),
                Ok(WindowAction::ForceQuit)
            ));
        }
    }
}
