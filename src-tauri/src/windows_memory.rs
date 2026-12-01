//! WebView2 memory targets are advisory. Older runtimes can use their defaults.
use tauri::{
    webview::{PageLoadEvent, PageLoadPayload},
    Manager, Webview, WebviewWindow, Wry,
};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use windows_core::Interface;

pub(super) fn page_loaded(view: &Webview<Wry>, load: &PageLoadPayload<'_>) {
    let url = load.url();
    let production =
        matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost");
    let development = cfg!(debug_assertions)
        && view
            .config()
            .build
            .dev_url
            .as_ref()
            .is_some_and(|dev| dev.origin() == url.origin());
    if view.label() == "main"
        && load.event() == PageLoadEvent::Finished
        && (production || development)
    {
        let _ = view.eval(include_str!("windows_memory.js"));
    }
}

#[tauri::command]
pub(super) fn set_memory_idle(webview: WebviewWindow, idle: bool) -> Result<(), String> {
    if idle {
        if let Some(state) = webview.try_state::<super::Desktop>() {
            state.db.shrink_idle_memory();
        }
    }
    webview
        .with_webview(move |view| unsafe {
            // The controller and its COM interfaces must be used on the WebView UI thread.
            let level = if idle {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = view
                .controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_19>())
                .and_then(|core| core.SetMemoryUsageTargetLevel(level));
        })
        .map_err(|error| error.to_string())
}
