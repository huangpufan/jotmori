//! Verified daily snapshots. Only tagged databases in the reserved auto directory are rotated.
use super::equal_rows;
use super::{
    atomic_fs::no_sidecars, backup::verified_backup, err, BackupReport, ExistingFile, Result,
};
use crate::Store;
use serde::Serialize;
use std::{
    collections::HashSet,
    fs::{self, File, Metadata},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

// SQLite's application_id field marks our copies without modifying the live DB or its schema.
pub(super) const AUTO_ID: u32 = u32::from_be_bytes(*b"JMA1");

#[derive(Debug, Serialize)]
pub struct BackupEntry {
    pub name: String,
    pub relative_path: PathBuf,
    pub bytes: u64,
    /// Unix milliseconds, like note timestamps.
    pub modified_at: u64,
    pub kind: &'static str,
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(err(e)),
    }
}

fn redirected(m: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    m.is_symlink()
}

fn require_dir(path: &Path) -> Result<()> {
    if metadata(path)?.is_some_and(|m| m.is_dir() && !redirected(&m)) {
        Ok(())
    } else {
        Err(format!("备份目录不可用：{}", path.display()))
    }
}

fn auto_day(path: &Path) -> Result<Option<u64>> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Ok(None);
    };
    let number = name
        .strip_prefix("daily-")
        .and_then(|n| n.strip_suffix(".db"));
    let Some(day) = number.and_then(|n| n.parse::<u64>().ok()) else {
        return Ok(None);
    };
    if name != format!("daily-{day}.db") {
        return Ok(None);
    }

    // Earlier hosts let manual backups use arbitrary names, including daily-N.db.
    // Inspect just the SQLite header before treating a name as ours.
    let mut header = [0; 72];
    match File::open(path).and_then(|mut file| file.read_exact(&mut header)) {
        Ok(()) => {
            let tagged =
                &header[..16] == b"SQLite format 3\0" && header[68..] == AUTO_ID.to_be_bytes();
            Ok(tagged.then_some(day))
        }
        Err(e) if matches!(e.kind(), ErrorKind::UnexpectedEof | ErrorKind::NotFound) => Ok(None),
        Err(e) => Err(err(e)),
    }
}

fn push_entry(
    entries: &mut Vec<BackupEntry>,
    root: &Path,
    path: &Path,
    m: Metadata,
    kind: &'static str,
) -> Result<()> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Ok(());
    };
    entries.push(BackupEntry {
        name: name.to_owned(),
        relative_path: path.strip_prefix(root).map_err(err)?.into(),
        bytes: m.len(),
        modified_at: m
            .modified()
            .map_err(err)?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        kind,
    });
    Ok(())
}

fn backup_file(path: &Path) -> Result<bool> {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return Ok(false);
    };
    // A manual backup may have a custom extension. Ignore SQLite sidecars and
    // the unpublished files used by the atomic publisher.
    if name.starts_with(".jotmori-")
        || ["-wal", "-shm", "-journal"]
            .iter()
            .any(|s| name.ends_with(s))
    {
        return Ok(false);
    }
    let mut magic = [0; 16];
    match File::open(path).and_then(|mut f| f.read_exact(&mut magic)) {
        Ok(()) => Ok(&magic == b"SQLite format 3\0"),
        Err(e) if matches!(e.kind(), ErrorKind::UnexpectedEof | ErrorKind::NotFound) => Ok(false),
        Err(e) => Err(err(e)),
    }
}

pub fn list_backups(data_dir: &Path) -> Result<Vec<BackupEntry>> {
    require_dir(data_dir)?;
    let backups = data_dir.join("backups");
    let mut entries = Vec::new();
    let rollback = data_dir.join("notes.db.v1.bak");
    if let Some(m) = metadata(&rollback)?.filter(|m| m.is_file() && !redirected(m)) {
        push_entry(&mut entries, data_dir, &rollback, m, "v1_rollback")?;
    }
    let mut pending = vec![backups.clone()];
    while let Some(dir) = pending.pop() {
        if !metadata(&dir)?.is_some_and(|m| m.is_dir() && !redirected(&m)) {
            continue;
        }
        let automatic = dir.parent() == Some(&backups)
            && dir
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("auto"));
        for entry in fs::read_dir(&dir).map_err(err)? {
            let path = entry.map_err(err)?.path();
            let Some(m) = metadata(&path)?.filter(|m| !redirected(m)) else {
                continue;
            };
            if m.is_dir() {
                pending.push(path);
            } else if m.is_file() && backup_file(&path)? {
                let kind = if automatic && auto_day(&path)?.is_some() {
                    "auto"
                } else {
                    "manual"
                };
                push_entry(&mut entries, data_dir, &path, m, kind)?;
            }
        }
    }
    entries.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then(a.relative_path.cmp(&b.relative_path))
    });
    Ok(entries)
}

// Compare logical metadata across restarts and WAL checkpoints. Body edits advance revision,
// version rows are immutable, and stars, selection and settings can change independently.
fn same_state(live: &Path, prior: &Path) -> Result<bool> {
    let mut live = Store::open_readonly(live)?;
    let live = live.transaction().map_err(err)?;
    let prior = Store::open_readonly(prior)?;
    for sql in [
        "SELECT id,revision,updated_at,deleted_at,starred,selection_start,selection_end FROM notes ORDER BY id",
        "SELECT count(*),max(id) FROM versions",
        "SELECT key,value FROM settings ORDER BY key",
    ] {
        if !equal_rows(&live, &prior, sql).map_err(err)? {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn run_rolling_backup(
    db_path: &Path,
    backups_root: &Path,
    keep_daily: usize,
    keep_weekly: usize,
) -> Result<Option<BackupReport>> {
    let today = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(err)?
        .as_secs()
        / 86400;
    run_rolling_backup_at(db_path, backups_root, keep_daily, keep_weekly, today)
}

#[doc(hidden)]
pub fn run_rolling_backup_at(
    db_path: &Path,
    backups_root: &Path,
    keep_daily: usize,
    keep_weekly: usize,
    today: u64,
) -> Result<Option<BackupReport>> {
    // The desktop is single-instance. Timer and explicit requests can still race.
    static ROTATION: Mutex<()> = Mutex::new(());
    let _guard = ROTATION.lock().map_err(err)?;
    let data = db_path.parent().ok_or("缺少数据目录")?;
    if backups_root != data.join("backups") || keep_daily == 0 {
        return Err("备份位置或保留天数无效".into());
    }
    require_dir(data)?;
    if !metadata(db_path)?.is_some_and(|m| m.is_file() && !redirected(&m)) {
        return Err("数据库不可用".into());
    }
    let auto = backups_root.join("auto");
    for path in [backups_root, &auto] {
        if metadata(path)?.is_none() {
            fs::create_dir_all(path).map_err(err)?;
        }
        require_dir(path)?;
    }

    let mut days = Vec::new();
    for entry in fs::read_dir(&auto).map_err(err)? {
        let path = entry.map_err(err)?.path();
        if metadata(&path)?.is_some_and(|m| m.is_file() && !redirected(&m)) {
            if let Some(day) = auto_day(&path)? {
                days.push(day);
            }
        }
    }
    days.sort_unstable_by(|a, b| b.cmp(a));
    let path_for = |day| auto.join(format!("daily-{day}.db"));
    // Future slots are left intact until their own date returns.
    days.retain(|day| *day <= today);
    let mut unchanged = false;
    if let Some(previous) = days.first() {
        let prior = path_for(*previous);
        no_sidecars(&prior)?;
        // If the prior copy is unreadable, publish a freshly verified snapshot before pruning.
        unchanged = same_state(db_path, &prior).unwrap_or(false);
    }
    let report = if unchanged {
        None
    } else {
        let dest = path_for(today);
        let policy = match metadata(&dest)? {
            None => ExistingFile::Refuse,
            Some(m) if m.is_file() && !redirected(&m) && auto_day(&dest)? == Some(today) => {
                ExistingFile::Replace
            }
            _ => return Err(format!("自动备份位置已有其他文件：{}", dest.display())),
        };
        let report = verified_backup(db_path, &dest, 128, None, policy, Some(AUTO_ID))?;
        if days.first() != Some(&today) {
            days.insert(0, today);
        }
        Some(report)
    };

    // Preserve the newest recovery point through long idle periods. Weeks start on Monday.
    let latest = days[0];
    let cutoff = latest.saturating_sub(keep_daily as u64 - 1);
    let last_older_week = cutoff.saturating_sub(1).saturating_add(3) / 7;
    let mut weeks = HashSet::new();
    const MIN_PRESERVED_BACKUPS: usize = 3;
    let mut unchecked_prior = Vec::new();
    let mut verified_prior = 0;
    for d in days.into_iter().skip(1) {
        if d >= cutoff {
            unchecked_prior.push(d);
            continue;
        }
        let week = d.saturating_add(3) / 7;
        if last_older_week - week < keep_weekly as u64 && weeks.insert(week) {
            unchecked_prior.push(d);
            continue;
        }
        // Only pay for integrity checks when a deletion is actually possible.
        while verified_prior < MIN_PRESERVED_BACKUPS {
            let Some(prior) = unchecked_prior.pop() else {
                break;
            };
            if Store::open_readonly(&path_for(prior))
                .and_then(|conn| super::backup::validate(&conn))
                .is_ok()
            {
                verified_prior += 1;
            }
        }
        if verified_prior < MIN_PRESERVED_BACKUPS {
            unchecked_prior.push(d);
            continue;
        }
        let path = path_for(d);
        no_sidecars(&path)?;
        if metadata(&path)?.is_some_and(|m| m.is_file() && !redirected(&m))
            && auto_day(&path)? == Some(d)
        {
            fs::remove_file(path).map_err(err)?;
        }
    }
    Ok(report)
}
