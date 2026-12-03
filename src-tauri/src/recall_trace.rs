use serde::Serialize;
use std::{sync::Mutex, time::Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Clone, Copy, Debug)]
pub enum RecallStage {
    #[cfg(any(windows, test))]
    MemoryWake,
    WindowShown,
    Foreground,
    FocusEmitted,
    EditorReady,
    FirstInput,
    SqliteCommit,
}

#[derive(Clone, Copy, Default, Debug, Serialize)]
pub struct RecallTimings {
    pub hotkey_received_ms: f64,
    pub memory_wake_ms: Option<f64>,
    pub window_shown_ms: Option<f64>,
    pub foreground_ms: Option<f64>,
    pub focus_emitted_ms: Option<f64>,
    pub editor_ready_ms: Option<f64>,
    pub first_input_ms: Option<f64>,
    pub sqlite_commit_ms: Option<f64>,
}

/// Each new recall supersedes the previous one. Its ID follows the focus event and DB write.
#[derive(Default)]
pub struct RecallTrace {
    id: u64,
    received: Option<Instant>,
    timings: RecallTimings,
}

impl RecallTrace {
    pub fn begin(&mut self, received: Instant) -> u64 {
        self.id = self.id.wrapping_add(1);
        self.received = Some(received);
        self.timings = RecallTimings::default();
        self.id
    }

    pub fn active_id(&self) -> Option<u64> {
        self.received.map(|_| self.id)
    }

    pub fn mark(&mut self, id: u64, stage: RecallStage) {
        self.mark_at(id, stage, Instant::now());
    }

    fn mark_at(&mut self, id: u64, stage: RecallStage, at: Instant) {
        if id != self.id {
            return;
        }
        let Some(delta) = self
            .received
            .and_then(|start| at.checked_duration_since(start))
        else {
            return;
        };
        let slot = match stage {
            #[cfg(any(windows, test))]
            RecallStage::MemoryWake => &mut self.timings.memory_wake_ms,
            RecallStage::WindowShown => &mut self.timings.window_shown_ms,
            RecallStage::Foreground => &mut self.timings.foreground_ms,
            RecallStage::FocusEmitted => &mut self.timings.focus_emitted_ms,
            RecallStage::EditorReady => &mut self.timings.editor_ready_ms,
            RecallStage::FirstInput => &mut self.timings.first_input_ms,
            RecallStage::SqliteCommit => &mut self.timings.sqlite_commit_ms,
        };
        slot.get_or_insert(delta.as_secs_f64() * 1000.0);
    }

    pub fn snapshot(&self) -> Option<(u64, RecallTimings)> {
        self.received.map(|_| (self.id, self.timings))
    }
}

pub(super) async fn trace_save(
    trace: &Mutex<RecallTrace>,
    save: impl std::future::Future<Output = super::Result<serde_json::Value>>,
) -> super::Result<serde_json::Value> {
    let trace_id = trace.lock().ok().and_then(|t| t.active_id());
    let result = save.await?;
    let committed = result.get("committed").and_then(|v| v.as_bool()) == Some(true);
    let wrote = result
        .get("wrote")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if committed && wrote {
        if let (Some(id), Ok(mut trace)) = (trace_id, trace.lock()) {
            trace.mark(id, RecallStage::SqliteCommit);
        }
    }
    Ok(result)
}

fn mark(window: &WebviewWindow, id: u64, stage: RecallStage) {
    if let Ok(mut trace) = window.state::<Mutex<RecallTrace>>().lock() {
        trace.mark(id, stage);
    }
}

#[cfg(windows)]
fn wake_webview(window: &WebviewWindow, id: u64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let target = window.clone();
    // COM is apartment-bound. Record completion inside the callback on the UI thread.
    let _ = window.with_webview(move |view| {
        let result = unsafe {
            view.controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_19>())
                .and_then(|core| {
                    core.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL)
                })
        };
        if result.is_ok() {
            mark(&target, id, RecallStage::MemoryWake);
        }
    });
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct WorkAreaStamp {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_bits: u64,
}

impl WorkAreaStamp {
    fn read(window: &WebviewWindow) -> Option<Self> {
        let monitor = window.current_monitor().ok()??;
        let area = monitor.work_area();
        if area.size.width == 0 || area.size.height == 0 {
            return None;
        }
        Some(Self {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
            scale_bits: monitor.scale_factor().to_bits(),
        })
    }
}

/// The external generation changes on move, resize, scale or display notifications.
/// The local work-area stamp also catches silent monitor changes while hidden.
#[derive(Default)]
pub struct GeometryGuard {
    last_verified_seq: u64,
    work_area: Option<WorkAreaStamp>,
}

impl GeometryGuard {
    fn needs_fit(&mut self, seq: u64, area: Option<WorkAreaStamp>) -> bool {
        if area.is_some() && self.last_verified_seq == seq && self.work_area == area {
            return false;
        }
        self.work_area = None;
        true
    }

    fn verified(&mut self, seq: u64, current_seq: u64, area: Option<WorkAreaStamp>) {
        if seq == current_seq {
            self.last_verified_seq = seq;
            self.work_area = area;
        }
    }
}

/// Run on the window event thread after setup or a settled geometry change.
/// Successful fits here can also satisfy subsequent recalls.
pub fn fit_if_needed(
    window: &WebviewWindow,
    geometry_seq: fn(&AppHandle) -> u64,
    fit: fn(&WebviewWindow) -> Result<(), String>,
) -> Result<(), String> {
    if window.is_minimized().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let app = window.app_handle();
    let seq = geometry_seq(app);
    let area = WorkAreaStamp::read(window);
    let guard = window.state::<Mutex<GeometryGuard>>();
    if guard
        .lock()
        .map_err(|e| e.to_string())?
        .needs_fit(seq, area)
    {
        fit(window)?;
        // Geometry events caused by fitting or a simultaneous display change invalidate this pass.
        let after = WorkAreaStamp::read(window);
        if area == after {
            guard
                .lock()
                .map_err(|e| e.to_string())?
                .verified(seq, geometry_seq(app), after);
        }
    }
    Ok(())
}

/// Manage Mutex<RecallTrace> and Mutex<GeometryGuard> once at setup. Pass the ID from begin().
/// The callbacks load the live geometry generation and fit the window's *current* geometry.
pub fn fast_show(
    window: &WebviewWindow,
    id: u64,
    geometry_seq: fn(&AppHandle) -> u64,
    fit: fn(&WebviewWindow) -> Result<(), String>,
) -> Result<(), String> {
    #[cfg(windows)]
    wake_webview(window, id);
    if window.is_minimized().map_err(|e| e.to_string())? {
        window.unminimize().map_err(|e| e.to_string())?;
    }
    window.show().map_err(|e| e.to_string())?;
    mark(window, id, RecallStage::WindowShown);
    window.set_focus().map_err(|e| e.to_string())?;
    if window.is_focused().unwrap_or(false) {
        mark(window, id, RecallStage::Foreground);
    }
    window
        .emit_to(window.label(), "focus-editor", id)
        .map_err(|e| e.to_string())?;
    mark(window, id, RecallStage::FocusEmitted);

    // run_on_main_thread can run inline on the UI thread. Post from a worker so there is
    // never synchronous monitor enumeration in the shortcut handler. Run read/fit together
    // on the UI thread to avoid applying a pre-drag rectangle after another move.
    let window = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let target = window.clone();
        let result = window.run_on_main_thread(move || {
            let result = target
                .is_visible()
                .map_err(|e| e.to_string())
                .and_then(|visible| {
                    if visible {
                        fit_if_needed(&target, geometry_seq, fit)
                    } else {
                        Ok(())
                    }
                });
            if let Err(error) = result {
                let _ = target.emit("desktop-error", error);
            }
        });
        if let Err(error) = result {
            let _ = window.emit("desktop-error", error.to_string());
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stages_are_independent_first_observations_relative_to_hotkey() {
        let start = Instant::now();
        let mut trace = RecallTrace::default();
        assert!(trace.snapshot().is_none());
        let id = trace.begin(start);
        let stages = [
            RecallStage::MemoryWake,
            RecallStage::WindowShown,
            RecallStage::Foreground,
            RecallStage::FocusEmitted,
            RecallStage::EditorReady,
            RecallStage::FirstInput,
            RecallStage::SqliteCommit,
        ];
        for (i, stage) in stages.into_iter().enumerate() {
            trace.mark_at(
                id,
                stage,
                start + Duration::from_micros(125 * (i as u64 + 1)),
            );
        }
        trace.mark_at(id, RecallStage::FirstInput, start + Duration::from_secs(2));
        let (_, t) = trace.snapshot().unwrap();
        assert_eq!(t.hotkey_received_ms, 0.0);
        assert_eq!(
            [
                t.memory_wake_ms,
                t.window_shown_ms,
                t.foreground_ms,
                t.focus_emitted_ms,
                t.editor_ready_ms,
                t.first_input_ms,
                t.sqlite_commit_ms
            ],
            [
                Some(0.125),
                Some(0.25),
                Some(0.375),
                Some(0.5),
                Some(0.625),
                Some(0.75),
                Some(0.875)
            ]
        );
    }

    #[test]
    fn a_new_recall_discards_old_ipc_and_commit_completions() {
        let mut trace = RecallTrace::default();
        let start = Instant::now();
        let first = trace.begin(start);
        let second = trace.begin(start + Duration::from_millis(1));
        trace.mark(first, RecallStage::SqliteCommit);
        trace.mark_at(second, RecallStage::EditorReady, start);
        let (id, t) = trace.snapshot().unwrap();
        assert_eq!(id, second);
        assert!(t.editor_ready_ms.is_none() && t.sqlite_commit_ms.is_none());
    }

    #[test]
    fn geometry_requires_matching_sequence_and_display_work_area() {
        let first_area = WorkAreaStamp {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            scale_bits: 1f64.to_bits(),
        };
        let first = Some(first_area);
        let second = Some(WorkAreaStamp {
            x: -1920,
            ..first_area
        });
        let mut guard = GeometryGuard::default();
        assert!(guard.needs_fit(0, first));
        guard.verified(0, 0, first);
        assert!(!guard.needs_fit(0, first));
        assert!(guard.needs_fit(0, None));
        assert!(guard.needs_fit(0, first));
        assert!(guard.needs_fit(0, second));
        assert!(guard.needs_fit(1, first));
        guard.verified(1, 2, second);
        assert!(guard.needs_fit(2, second));
        guard.verified(2, 2, second);
        assert!(!guard.needs_fit(2, second));
    }
}
