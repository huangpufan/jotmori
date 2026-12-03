use super::{err, Desktop, Result};
use notes_core::{Geometry, Settings};
use tauri::{AppHandle, State};
use tauri_plugin_autostart::ManagerExt;

pub(super) const AUTOSTART_FLAG: &str = "--autostart";

#[derive(Debug, PartialEq)]
pub(super) enum StartupAutostartPolicy {
    Apply(bool),
    PreserveExisting(String),
}

pub(super) fn resolve_startup_state(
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

pub(super) fn launched_by_autostart(args: impl IntoIterator<Item = impl AsRef<str>>) -> bool {
    args.into_iter().any(|arg| arg.as_ref() == AUTOSTART_FLAG)
}

#[cfg(any(target_os = "linux", test))]
fn with_hidden_login_flag(command: &str) -> Option<String> {
    if command
        .split_whitespace()
        .any(|token| token == AUTOSTART_FLAG)
    {
        return None;
    }
    Some(format!("{} {AUTOSTART_FLAG}", command.trim_end()))
}

// Legacy Run values (and auto-launch's current writer) may leave a path with spaces unquoted.
#[cfg(any(windows, test))]
fn windows_login_command(command: &str) -> Option<String> {
    let command = command.trim();
    let (path, args) = if let Some(quoted) = command.strip_prefix('"') {
        quoted.split_once('"')?
    } else {
        let lower = command.to_ascii_lowercase();
        let end = lower
            .match_indices(".exe")
            .map(|(i, _)| i + 4)
            .find(|&i| command[i..].is_empty() || command[i..].starts_with(char::is_whitespace))?;
        command.split_at(end)
    };
    let args = args.trim();
    // A flag embedded in a quoted argument is not an argument of its own.
    let mut quoted = false;
    let flagged = args
        .split(|c: char| {
            if c == '"' {
                quoted = !quoted;
            }
            c.is_whitespace() && !quoted
        })
        .any(|arg| arg == AUTOSTART_FLAG || arg == r#""--autostart""#);
    let needs_quotes = path.contains(char::is_whitespace) && !command.starts_with('"');
    if flagged && !needs_quotes {
        return None;
    }
    let mut updated = if command.starts_with('"') || needs_quotes {
        format!(r#""{path}""#)
    } else {
        path.to_owned()
    };
    if !args.is_empty() {
        updated.push(' ');
        updated.push_str(args);
    }
    if !flagged {
        updated.push(' ');
        updated.push_str(AUTOSTART_FLAG);
    }
    Some(updated)
}

pub(super) fn apply_autostart(app: &AppHandle, enable: bool) -> Result<()> {
    let manager = app.autolaunch();
    let current = manager
        .is_enabled()
        .map_err(|e| format!("无法读取开机启动状态：{e}"))?;
    if enable {
        if current {
            // Keep the existing program path. Only add the flag that hides the window.
            return ensure_hidden_login_flag(&app.package_info().name);
        }
        manager
            .enable()
            .map_err(|e| format!("无法启用开机启动：{e}"))?;
        #[cfg(windows)]
        if let Err(error) = patch_windows_login_command(&app.package_info().name) {
            manager
                .disable()
                .map_err(|e| format!("{error}；无法撤销开机启动：{e}"))?;
            return Err(error);
        }
        return Ok(());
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
    if let Some(updated) = windows_login_command(&current) {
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
pub(super) async fn set_autostart(
    app: AppHandle,
    state: State<'_, Desktop>,
    value: bool,
) -> Result<bool> {
    let _guard = state.settings_lock.lock().await;
    let prior_os = app
        .autolaunch()
        .is_enabled()
        .map_err(|e| format!("无法读取系统开机启动状态：{e}"))?;
    apply_autostart(&app, value)?;
    if let Err(e) = state
        .db
        .call(move |s| s.set_setting("autostart", if value { "true" } else { "false" }))
        .await
    {
        let rollback = apply_autostart(&app, prior_os).and_then(|()| {
            let observed = app
                .autolaunch()
                .is_enabled()
                .map_err(|err| format!("无法核验系统开机启动回滚状态：{err}"))?;
            if observed != prior_os {
                return Err("系统开机启动状态回滚后不一致".into());
            }
            Ok(())
        });
        if let Err(rollback_err) = rollback {
            return Err(format!("{e}；同时系统开机启动回滚失败：{rollback_err}"));
        }
        return Err(e);
    }
    let mut c = state.config.lock().map_err(err)?;
    c.autostart = value;
    c.autostart_error = None;
    Ok(value)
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
    fn only_the_login_flag_keeps_the_window_hidden() {
        assert!(launched_by_autostart(["jotmori.exe", "--autostart"]));
        assert!(!launched_by_autostart(["jotmori.exe"]));
        assert!(!launched_by_autostart(["jotmori.exe", "--minimized"]));
    }

    #[test]
    fn windows_login_quotes_only_the_executable_and_repairs_old_flagged_entries() {
        let path = r"C:\Users\Alice Smith\AppData\Local\Jotmori\jotmori.exe";
        let expected = format!(r#""{path}" --autostart"#);
        for old in [
            path.to_owned(),
            format!("{path} --autostart"),
            format!(r#""{path}""#),
        ] {
            assert_eq!(windows_login_command(&old), Some(expected.clone()));
        }
        assert_eq!(windows_login_command(&expected), None);
        let args = r#"--profile "Alice Smith""#;
        assert_eq!(
            windows_login_command(&format!("{path} {args}")),
            Some(format!(r#""{path}" {args} --autostart"#))
        );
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
