use super::{err, Result};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn timestamp_suffix() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{ms}-{seq}")
}

pub(super) fn resolve_confined_path(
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

pub(super) fn backup_source(data_dir: &Path, backup_path: String) -> Result<PathBuf> {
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
}
