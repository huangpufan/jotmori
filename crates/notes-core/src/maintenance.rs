//! File operations run outside the write actor; mutations receive its connection.
use crate::{compute_title_and_preview, Note, Store};
use rusqlite::{
    backup::{Backup, StepResult},
    params, Connection, OptionalExtension, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fmt::Display,
    fs::{self, File, OpenOptions},
    io::{self, BufReader, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;
fn err(e: impl Display) -> String {
    e.to_string()
}

#[derive(Debug, Serialize)]
pub struct BackupReport {
    pub path: PathBuf,
    pub bytes: u64,
    pub notes_count: i64,
    pub versions_count: i64,
    pub sqlite_version: String,
    pub quick_check: String,
    pub foreign_key_ok: bool,
    pub sha256: String,
}
#[derive(Debug, Serialize)]
pub struct RestoreReport {
    pub db_path: PathBuf,
    pub notes_count: i64,
    pub versions_count: i64,
    pub schema_version: i64,
}
#[derive(Debug, Serialize)]
pub struct IntegrityReport {
    pub quick_check: String,
    pub foreign_key_ok: bool,
    pub sqlite_version: String,
    pub schema_version: i64,
    pub notes_count: i64,
    pub trashed_count: i64,
    pub versions_count: i64,
    pub db_bytes: u64,
    pub wal_bytes: u64,
}
#[derive(Debug, Serialize)]
pub struct VacuumReport {
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub freed_bytes: u64,
}
#[derive(Debug, Serialize)]
pub struct ExportReport {
    pub path: PathBuf,
    pub bytes: u64,
    pub notes_count: i64,
}
#[derive(Debug, Deserialize)]
pub struct ImportInput {
    pub filename: String,
    pub content: String,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportConflictPolicy {
    CreateNew,
    SkipDuplicate,
    OverwriteByTitle,
}
#[derive(Debug, Default, Serialize)]
pub struct ImportReport {
    pub imported_ids: Vec<String>,
    pub skipped: usize,
    pub overwritten: usize,
}
#[derive(Debug, Default, Serialize)]
pub struct PurgeReport {
    pub purged_notes: usize,
    pub purged_versions: usize,
}

fn suffix(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(ending);
    name.into()
}

#[derive(Clone, Copy)]
pub enum ExistingFile {
    Replace,
    Refuse,
}

// Exclusive creation keeps concurrent publishers from unlinking one another's work.
struct Temp(PathBuf);
impl Temp {
    fn create(path: PathBuf) -> Result<(Self, File)> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(err)?;
        }
        let f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(err)?;
        Ok((Self(path), f))
    }
    fn publish(mut self, target: &Path, existing: ExistingFile) -> Result<()> {
        if let ExistingFile::Refuse = existing {
            return publish_new(self, target);
        }
        fs::rename(&self.0, target).map_err(err)?;
        // A new publisher can immediately reuse this name.
        self.0.clear();
        Ok(())
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.0);
        }
    }
}

// The destination can become occupied during verification. Publish without replacing a new owner.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn publish_new(mut temp: Temp, target: &Path) -> Result<()> {
    use std::{
        ffi::{c_char, c_int, c_uint, CString},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn renameat2(
            old_dir: c_int,
            old: *const c_char,
            new_dir: c_int,
            new: *const c_char,
            flags: c_uint,
        ) -> c_int;
    }
    const AT_FDCWD: c_int = -100;
    const RENAME_NOREPLACE: c_uint = 1;
    let from = CString::new(temp.0.as_os_str().as_bytes()).map_err(err)?;
    let to = CString::new(target.as_os_str().as_bytes()).map_err(err)?;
    // SAFETY: both paths are valid C strings for the duration of the syscall.
    if unsafe {
        renameat2(
            AT_FDCWD,
            from.as_ptr(),
            AT_FDCWD,
            to.as_ptr(),
            RENAME_NOREPLACE,
        )
    } != 0
    {
        return Err(err(io::Error::last_os_error()));
    }
    temp.0.clear();
    Ok(())
}

#[cfg(windows)]
fn publish_new(mut temp: Temp, target: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(from: *const u16, to: *const u16) -> i32;
    }
    let from = fs::canonicalize(&temp.0).map_err(err)?;
    let to = from.with_file_name(target.file_name().ok_or("缺少还原目标文件名")?);
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let (from, to) = (wide(&from), wide(&to));
    // SAFETY: MoveFileW receives two NUL-terminated paths and refuses to replace a file.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(err(io::Error::last_os_error()));
    }
    temp.0.clear();
    Ok(())
}

#[cfg(not(any(windows, all(target_os = "linux", target_env = "gnu"))))]
fn publish_new(temp: Temp, target: &Path) -> Result<()> {
    // A new directory entry is published atomically; Temp then unlinks the staging name.
    fs::hard_link(&temp.0, target).map_err(err)
}

fn scalar<T: rusqlite::types::FromSql>(conn: &Connection, sql: &str) -> Result<T> {
    conn.query_row(sql, [], |r| r.get(0)).map_err(err)
}
fn size_if_present(path: &Path) -> Result<u64> {
    match fs::metadata(path) {
        Ok(m) => Ok(m.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(err(e)),
    }
}
fn counts(conn: &Connection) -> Result<(i64, i64)> {
    conn.query_row(
        "SELECT (SELECT count(*) FROM notes), (SELECT count(*) FROM versions)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(err)
}
fn checks(conn: &Connection) -> Result<(String, bool)> {
    let mut stmt = conn.prepare("PRAGMA quick_check").map_err(err)?;
    let messages = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    let foreign_key_ok = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(err)?
        .query([])
        .map_err(err)?
        .next()
        .map_err(err)?
        .is_none();
    Ok((messages.join("\n"), foreign_key_ok))
}
fn validate(conn: &Connection) -> Result<(String, bool)> {
    let (quick, fk) = checks(conn)?;
    if quick != "ok" || !fk {
        return Err(format!(
            "数据库校验失败 (quick_check={quick}, foreign_key_ok={fk})"
        ));
    }
    Ok((quick, fk))
}
fn cancelled(cancel: Option<&AtomicBool>) -> Result<()> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        Err("备份已取消 (cancelled)".into())
    } else {
        Ok(())
    }
}
fn entry_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(err(e)),
    }
}

fn no_sidecars(path: &Path) -> Result<()> {
    for ext in ["-wal", "-shm", "-journal"] {
        if entry_exists(&suffix(path, ext))? {
            return Err(format!("目标存在 SQLite 日志文件：{}", path.display()));
        }
    }
    Ok(())
}
// Resolve the parent even when the destination does not yet exist (e.g. a future WAL file).
fn protect_source(src: &Path, dest: &Path) -> Result<()> {
    let source = fs::canonicalize(src).map_err(err)?;
    let name = dest.file_name().ok_or("无效的目标文件名")?;
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(err)?;
    let target = if dest.try_exists().map_err(err)? {
        fs::canonicalize(dest).map_err(err)?
    } else {
        fs::canonicalize(parent).map_err(err)?.join(name)
    };
    if ["", "-wal", "-shm", "-journal"]
        .iter()
        .any(|ext| suffix(&source, ext) == target)
    {
        return Err("目标与源数据库冲突".into());
    }
    Ok(())
}

fn copy_snapshot(
    src: &Connection,
    dst: &mut Connection,
    pages: i32,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    // A fixed WAL read transaction prevents repeated restarts under sustained writes.
    let snapshot = src.unchecked_transaction().map_err(err)?;
    let _: i64 = scalar(&snapshot, "PRAGMA schema_version")?;
    step_snapshot(&snapshot, dst, pages, cancel)?;
    snapshot.commit().map_err(err)?;
    let mode: String = scalar(dst, "PRAGMA journal_mode=DELETE")?;
    if mode != "delete" {
        return Err(format!("无法生成单文件备份：{mode}"));
    }
    Ok(())
}

fn step_snapshot(
    src: &Connection,
    dst: &mut Connection,
    pages: i32,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    let backup = Backup::new(src, dst).map_err(err)?;
    loop {
        cancelled(cancel)?;
        match backup.step(pages.max(16)).map_err(err)? {
            StepResult::Done => break,
            StepResult::More => thread::yield_now(),
            StepResult::Busy | StepResult::Locked => thread::sleep(Duration::from_millis(1)),
            other => return Err(format!("未知的备份状态：{other:?}")),
        }
    }
    Ok(())
}

pub fn hot_backup(
    src_db: &Path,
    dest_db: &Path,
    pages_per_step: i32,
    cancel: Option<&AtomicBool>,
) -> Result<BackupReport> {
    hot_backup_with_policy(
        src_db,
        dest_db,
        pages_per_step,
        cancel,
        ExistingFile::Replace,
    )
}

pub fn hot_backup_with_policy(
    src_db: &Path,
    dest_db: &Path,
    pages_per_step: i32,
    cancel: Option<&AtomicBool>,
    existing: ExistingFile,
) -> Result<BackupReport> {
    let src = Store::open_readonly(src_db)?;
    cancelled(cancel)?;
    protect_source(src_db, dest_db)?;
    no_sidecars(dest_db)?;
    let temp_path = suffix(dest_db, ".tmp");
    no_sidecars(&temp_path)?;
    let (temp, file) = Temp::create(temp_path)?;
    drop(file);
    let mut dst = Connection::open(&temp.0).map_err(err)?;
    copy_snapshot(&src, &mut dst, pages_per_step, cancel)?;
    let (quick_check, foreign_key_ok) = validate(&dst)?;
    let (notes_count, versions_count) = counts(&dst)?;
    let sqlite_version = scalar(&dst, "SELECT sqlite_version()")?;
    dst.close().map_err(|(_, e)| err(e))?;
    let bytes = fs::metadata(&temp.0).map_err(err)?.len();
    let sha256 = sha256_reader(File::open(&temp.0).map_err(err)?, cancel)?;
    cancelled(cancel)?;
    temp.publish(dest_db, existing)?;
    Ok(BackupReport {
        path: dest_db.into(),
        bytes,
        notes_count,
        versions_count,
        sqlite_version,
        quick_check,
        foreign_key_ok,
        sha256,
    })
}

/// Restore into an unused database slot. A running Store may still own an existing main file.
pub fn restore_backup_to_dir(backup_db: &Path, target_dir: &Path) -> Result<RestoreReport> {
    let source = Store::open_readonly(backup_db)?;
    let db_path = target_dir.join("notes.db");
    protect_source(backup_db, &db_path)?;
    no_sidecars(&db_path)?;
    if db_path.try_exists().map_err(err)? {
        return Err("还原目录已有 notes.db，请选择新目录".into());
    }
    let temp_path = suffix(&db_path, ".restore.tmp");
    no_sidecars(&temp_path)?;
    let (temp, file) = Temp::create(temp_path)?;
    drop(file);
    let mut staged = Connection::open(&temp.0).map_err(err)?;
    // Validate and copy exactly the same source snapshot, including committed WAL pages.
    let tx = source.unchecked_transaction().map_err(err)?;
    validate(&tx)?;
    let version: i64 = scalar(&tx, "PRAGMA user_version")?;
    if !(1..=2).contains(&version) {
        return Err(format!("不支持的数据库版本：{version}"));
    }
    let required: i64 = scalar(&tx,"SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('notes','versions','settings')")?;
    if required != 3 {
        return Err("备份缺少必要的数据表".into());
    }
    // Check the columns used by Store before publishing even an empty database.
    for sql in [
        "SELECT id,content,revision,updated_at,deleted_at,selection_start,selection_end FROM notes",
        "SELECT id,note_id,content,created_at,reason FROM versions",
        "SELECT key,value FROM settings",
    ] {
        tx.prepare(sql).map_err(err)?;
    }
    if version == 2 {
        tx.prepare("SELECT title,preview,starred FROM notes")
            .map_err(err)?;
    }
    step_snapshot(&tx, &mut staged, 128, None)?;
    tx.commit().map_err(err)?;
    staged
        .execute_batch("PRAGMA journal_mode=DELETE")
        .map_err(err)?;
    staged.close().map_err(|(_, e)| err(e))?;

    // Exercise the production migration before publication. The source is the v1 rollback copy.
    let rollback = suffix(&temp.0, ".v1.bak");
    let rollback_tmp = suffix(&rollback, ".tmp");
    no_sidecars(&rollback_tmp)?;
    if entry_exists(&rollback)? || entry_exists(&rollback_tmp)? {
        return Err("还原暂存区已有迁移备份".into());
    }
    let rollback_cleanup = Temp(rollback);
    let rollback_tmp_cleanup = Temp(rollback_tmp);
    {
        let store = Store::open(&temp.0)?;
        store.settings()?;
        store.list("", false)?;
    }
    let staged = Connection::open(&temp.0).map_err(err)?;
    staged
        .execute_batch("PRAGMA journal_mode=DELETE")
        .map_err(err)?;
    validate(&staged)?;
    let (notes_count, versions_count) = counts(&staged)?;
    let schema_version = scalar(&staged, "PRAGMA user_version")?;
    staged.close().map_err(|(_, e)| err(e))?;
    drop(rollback_tmp_cleanup);
    drop(rollback_cleanup);
    publish_new(temp, &db_path)?;
    Store::open(&db_path)?.settings()?;
    Ok(RestoreReport {
        db_path,
        notes_count,
        versions_count,
        schema_version,
    })
}

fn new_note(conn: &Connection, content: &str, reason: &str) -> Result<Note> {
    let (title, preview) = compute_title_and_preview(content);
    let id = uuid::Uuid::new_v4().to_string();
    let updated_at = conn
        .query_row(
            "INSERT INTO notes(id,content,title,preview,updated_at)
         VALUES(?1,?2,?3,?4,CAST(unixepoch('subsec')*1000 AS INTEGER)) RETURNING updated_at",
            params![id, content, title, preview],
            |r| r.get(0),
        )
        .map_err(err)?;
    record_snapshot(conn, &id, reason)?;
    Ok(Note {
        id,
        content: content.into(),
        updated_at,
        revision: 0,
        deleted_at: None,
        selection_start: 0,
        selection_end: 0,
        starred: false,
    })
}
fn record_snapshot(conn: &Connection, id: &str, reason: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO versions(note_id,content,created_at,reason)
        SELECT id,content,CAST(unixepoch('subsec')*1000 AS INTEGER),?2 FROM notes WHERE id=?1",
        params![id, reason],
    )
    .map_err(err)?;
    conn.execute(
        "DELETE FROM versions WHERE note_id=?1 AND id NOT IN
        (SELECT id FROM versions WHERE note_id=?1 ORDER BY id DESC LIMIT 200)",
        [id],
    )
    .map_err(err)?;
    Ok(())
}

pub fn import_files(
    conn: &mut Connection,
    files: &[ImportInput],
    policy: ImportConflictPolicy,
) -> Result<ImportReport> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let mut report = ImportReport::default();
    for file in files {
        let ext = Path::new(&file.filename)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if !ext.eq_ignore_ascii_case("md") && !ext.eq_ignore_ascii_case("txt") {
            return Err(format!("仅支持 .md 和 .txt：{}", file.filename));
        }
        let (title, preview) = compute_title_and_preview(&file.content);
        match policy {
            ImportConflictPolicy::CreateNew => (),
            ImportConflictPolicy::SkipDuplicate => {
                let duplicate: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE deleted_at IS NULL AND (title=?1 OR content=?2))",
                    params![title,file.content], |r| r.get(0)).map_err(err)?;
                if duplicate {
                    report.skipped += 1;
                    continue;
                }
            }
            ImportConflictPolicy::OverwriteByTitle => {
                let existing: Option<String> = tx.query_row(
                    "SELECT id FROM notes WHERE deleted_at IS NULL AND title=?1 ORDER BY updated_at DESC,id LIMIT 1",
                    [&title], |r| r.get(0)).optional().map_err(err)?;
                if let Some(id) = existing {
                    record_snapshot(&tx, &id, "before_import")?;
                    tx.execute(
                        "UPDATE notes SET content=?2,title=?3,preview=?4,revision=revision+1,
                        updated_at=max(CAST(unixepoch('subsec')*1000 AS INTEGER),updated_at+1),
                        selection_start=0,selection_end=0 WHERE id=?1",
                        params![id, file.content, title, preview],
                    )
                    .map_err(err)?;
                    record_snapshot(&tx, &id, "import")?;
                    report.imported_ids.push(id);
                    report.overwritten += 1;
                    continue;
                }
            }
        }
        report
            .imported_ids
            .push(new_note(&tx, &file.content, "import")?.id);
    }
    tx.commit().map_err(err)?;
    Ok(report)
}

pub fn restore_version_as_new_note(
    conn: &mut Connection,
    note_id: &str,
    version_id: i64,
) -> Result<Note> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let content: String = tx
        .query_row(
            "SELECT content FROM versions WHERE note_id=?1 AND id=?2",
            params![note_id, version_id],
            |r| r.get(0),
        )
        .map_err(err)?;
    let note = new_note(&tx, &content, "restore_as_new")?;
    tx.commit().map_err(err)?;
    Ok(note)
}

fn purge(conn: &Connection, ids: &HashSet<&str>) -> Result<PurgeReport> {
    let mut report = PurgeReport::default();
    for id in ids {
        let trashed: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND deleted_at IS NOT NULL)",
                [id],
                |r| r.get(0),
            )
            .map_err(err)?;
        if !trashed {
            return Err("便签不在回收站，请刷新后重试".into());
        }
        report.purged_versions += conn
            .execute("DELETE FROM versions WHERE note_id=?1", [id])
            .map_err(err)?;
        report.purged_notes += conn
            .execute(
                "DELETE FROM notes WHERE id=?1 AND deleted_at IS NOT NULL",
                [id],
            )
            .map_err(err)?;
    }
    Ok(report)
}
pub fn purge_trashed_note(conn: &mut Connection, id: &str) -> Result<PurgeReport> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let report = purge(&tx, &HashSet::from([id]))?;
    tx.commit().map_err(err)?;
    Ok(report)
}
pub fn empty_trash(conn: &mut Connection, expected_ids: &[String]) -> Result<PurgeReport> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let actual = tx
        .prepare("SELECT id FROM notes WHERE deleted_at IS NOT NULL")
        .map_err(err)?
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    let expected = expected_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    if actual.len() != expected.len() || actual.iter().any(|id| !expected.contains(id.as_str())) {
        return Err("回收站内容已更改，请重新确认".into());
    }
    let report = purge(&tx, &expected)?;
    tx.commit().map_err(err)?;
    Ok(report)
}

pub fn integrity_check(conn: &Connection, db_path: &Path) -> Result<IntegrityReport> {
    let snapshot = conn.unchecked_transaction().map_err(err)?;
    let (quick_check, foreign_key_ok) = checks(&snapshot)?;
    let (notes_count, versions_count) = counts(&snapshot)?;
    let report = IntegrityReport {
        quick_check,
        foreign_key_ok,
        notes_count,
        versions_count,
        sqlite_version: scalar(&snapshot, "SELECT sqlite_version()")?,
        schema_version: scalar(&snapshot, "PRAGMA user_version")?,
        trashed_count: scalar(
            &snapshot,
            "SELECT count(*) FROM notes WHERE deleted_at IS NOT NULL",
        )?,
        db_bytes: fs::metadata(db_path).map_err(err)?.len(),
        wal_bytes: size_if_present(&suffix(db_path, "-wal"))?,
    };
    snapshot.commit().map_err(err)?;
    Ok(report)
}

#[cfg(all(
    target_os = "linux",
    target_pointer_width = "64",
    any(target_arch = "x86_64", target_arch = "aarch64"),
    any(target_env = "gnu", target_env = "musl")
))]
fn free_space(path: &Path) -> Result<u64> {
    use std::{
        ffi::{c_char, c_int, CString},
        os::unix::ffi::OsStrExt,
    };
    // LP64 Linux statvfs layout on the desktop architectures selected above.
    #[repr(C)]
    #[derive(Default)]
    struct StatVfs {
        block_size: u64,
        fragment_size: u64,
        blocks: u64,
        blocks_free: u64,
        blocks_available: u64,
        file_counts: [u64; 3],
        fsid: u64,
        flags: u64,
        name_max: u64,
        reserved: [c_int; 6],
    }
    unsafe extern "C" {
        fn statvfs(path: *const c_char, info: *mut StatVfs) -> c_int;
    }
    let path = CString::new(path.as_os_str().as_bytes()).map_err(err)?;
    let mut info = StatVfs::default();
    // SAFETY: the NUL-terminated path and writable C struct outlive this call.
    if unsafe { statvfs(path.as_ptr(), &mut info) } != 0 {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(info.fragment_size.saturating_mul(info.blocks_available))
}

#[cfg(all(
    unix,
    not(all(
        target_os = "linux",
        target_pointer_width = "64",
        any(target_arch = "x86_64", target_arch = "aarch64"),
        any(target_env = "gnu", target_env = "musl")
    ))
))]
fn free_space(path: &Path) -> Result<u64> {
    // POSIX df reports the space available to this user, including quotas/reserved blocks.
    let out = std::process::Command::new("df")
        .env("LC_ALL", "C")
        .arg("-Pk")
        .arg(fs::canonicalize(path).map_err(err)?)
        .output()
        .map_err(err)?;
    if !out.status.success() {
        return Err(format!(
            "无法查询可用磁盘空间：{}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    let text = String::from_utf8(out.stdout).map_err(err)?;
    let mut fields = text.lines().nth(1).unwrap_or("").split_whitespace();
    let mut prev = "";
    for word in fields.by_ref() {
        if word
            .strip_suffix('%')
            .and_then(|v| v.parse::<i32>().ok())
            .is_some()
        {
            if let Ok(blocks) = prev.parse::<u64>() {
                return Ok(blocks.saturating_mul(1024));
            }
        }
        prev = word;
    }
    Err("无法读取可用磁盘空间".into())
}
#[cfg(windows)]
fn free_space(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let absolute = fs::canonicalize(path).map_err(err)?;
    let directory: Vec<u16> = absolute
        .parent()
        .ok_or("数据库缺少父目录")?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut bytes = 0;
    // SAFETY: directory is NUL terminated and bytes is a writable ULARGE_INTEGER.
    if unsafe {
        GetDiskFreeSpaceExW(
            directory.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(bytes)
}
pub fn vacuum_database(
    conn: &mut Connection,
    db_path: &Path,
    available_disk_bytes: Option<u64>,
) -> Result<VacuumReport> {
    let db_bytes = fs::metadata(db_path).map_err(err)?.len();
    let required = db_bytes.saturating_mul(22) / 10 + 4 * 1024 * 1024;
    let available = match available_disk_bytes {
        Some(n) => n,
        None => free_space(db_path)?,
    };
    if available < required {
        return Err(format!(
            "磁盘空间不足：需要 {required} 字节，可用 {available} 字节"
        ));
    }
    let before_bytes = db_bytes.saturating_add(size_if_present(&suffix(db_path, "-wal"))?);
    let checkpoint = |conn: &Connection| -> Result<()> {
        let busy: i64 = scalar(conn, "PRAGMA wal_checkpoint(TRUNCATE)")?;
        if busy != 0 {
            return Err("数据库正被读取，无法截断 WAL".into());
        }
        Ok(())
    };
    checkpoint(conn)?;
    conn.execute_batch("VACUUM").map_err(err)?;
    checkpoint(conn)?;
    let after_bytes = fs::metadata(db_path)
        .map_err(err)?
        .len()
        .saturating_add(size_if_present(&suffix(db_path, "-wal"))?);
    Ok(VacuumReport {
        before_bytes,
        after_bytes,
        freed_bytes: before_bytes.saturating_sub(after_bytes),
    })
}

fn atomic_export(
    path: &Path,
    existing: ExistingFile,
    conn: &Connection,
    write: impl FnOnce(&mut BufWriter<File>) -> Result<i64>,
) -> Result<ExportReport> {
    if let Some(src) = conn.path().filter(|s| !s.is_empty()) {
        protect_source(Path::new(src), path)?;
    }
    let (temp, file) = Temp::create(suffix(path, ".tmp"))?;
    let mut out = BufWriter::new(file);
    let notes_count = write(&mut out)?;
    out.flush().map_err(err)?;
    out.get_ref().sync_all().map_err(err)?;
    let bytes = out.get_ref().metadata().map_err(err)?.len();
    drop(out);
    temp.publish(path, existing)?;
    Ok(ExportReport {
        path: path.into(),
        bytes,
        notes_count,
    })
}
pub fn export_note_markdown(
    conn: &Connection,
    note_id: &str,
    dest_path: &Path,
) -> Result<ExportReport> {
    export_note_markdown_with_policy(conn, note_id, dest_path, ExistingFile::Replace)
}

pub fn export_note_markdown_with_policy(
    conn: &Connection,
    note_id: &str,
    dest_path: &Path,
    existing: ExistingFile,
) -> Result<ExportReport> {
    atomic_export(dest_path, existing, conn, |out| {
        let content: String = conn
            .query_row("SELECT content FROM notes WHERE id=?1", [note_id], |r| {
                r.get(0)
            })
            .map_err(err)?;
        out.write_all(content.as_bytes()).map_err(err)?;
        Ok(1)
    })
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};
fn crc32(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(!0u32, |crc, b| {
        CRC_TABLE[((crc as u8) ^ b) as usize] ^ (crc >> 8)
    })
}

struct StoredZip<'a> {
    out: &'a mut BufWriter<File>,
    directory: Vec<u8>,
    entries: u16,
}
fn u16le(out: &mut Vec<u8>, n: u16) {
    out.extend(n.to_le_bytes());
}
fn u32le(out: &mut Vec<u8>, n: u32) {
    out.extend(n.to_le_bytes());
}
fn zip32(n: u64) -> Result<u32> {
    if n >= u32::MAX as u64 {
        Err("超过 ZIP32 大小限制".into())
    } else {
        Ok(n as u32)
    }
}
impl StoredZip<'_> {
    fn entry(&mut self, name: &str, data: &[u8]) -> Result<()> {
        if self.entries == u16::MAX - 1 {
            return Err("超过 ZIP32 条目数限制".into());
        }
        let offset = zip32(self.out.stream_position().map_err(err)?)?;
        let size = zip32(data.len() as u64)?;
        let mut common = Vec::with_capacity(26);
        for n in [20, 0x0800, 0, 0, 33] {
            u16le(&mut common, n);
        } // UTF-8, stored, 1980-01-01
        for n in [crc32(data), size, size] {
            u32le(&mut common, n);
        }
        u16le(&mut common, u16::try_from(name.len()).map_err(err)?);
        u16le(&mut common, 0); // extra length
        self.out
            .write_all(&0x04034b50u32.to_le_bytes())
            .map_err(err)?;
        self.out.write_all(&common).map_err(err)?;
        self.out.write_all(name.as_bytes()).map_err(err)?;
        self.out.write_all(data).map_err(err)?;
        let dir = &mut self.directory;
        u32le(dir, 0x02014b50);
        u16le(dir, 20);
        dir.extend(common);
        for _ in 0..3 {
            u16le(dir, 0);
        } // comment, disk, internal attributes
        u32le(dir, 0);
        u32le(dir, offset);
        dir.extend(name.as_bytes());
        self.entries += 1;
        Ok(())
    }
    fn finish(self) -> Result<()> {
        let offset = zip32(self.out.stream_position().map_err(err)?)?;
        let size = zip32(self.directory.len() as u64)?;
        zip32(u64::from(offset) + u64::from(size) + 22)?;
        let mut end = Vec::with_capacity(22);
        u32le(&mut end, 0x06054b50);
        for n in [0, 0, self.entries, self.entries] {
            u16le(&mut end, n);
        }
        u32le(&mut end, size);
        u32le(&mut end, offset);
        u16le(&mut end, 0);
        self.out.write_all(&self.directory).map_err(err)?;
        self.out.write_all(&end).map_err(err)
    }
}
fn archive_name(title: &str, id: &str, trashed: bool, used: &mut HashSet<String>) -> String {
    let mut safe = String::new();
    for c in title.trim().chars() {
        if safe.len() + c.len_utf8() > 200 {
            break;
        }
        safe.push(if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
            '_'
        } else {
            c
        });
    }
    let safe = safe.trim_matches(['.', ' ']);
    let mut base = if safe.is_empty() {
        "未命名".into()
    } else {
        safe.to_owned()
    };
    let device = safe
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&device.as_str())
        || ["COM", "LPT"].iter().any(|p| {
            device.strip_prefix(p).is_some_and(|n| {
                ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].contains(&n)
            })
        })
    {
        base.insert(0, '_');
    }
    let short: String = id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect();
    let folder = if trashed { "trash/" } else { "" };
    let stem = format!("{folder}{base}-{short}");
    let mut name = format!("{stem}.md");
    let mut serial = 1;
    while !used.insert(name.to_lowercase()) {
        serial += 1;
        name = format!("{stem}-{serial}.md");
    }
    name
}
pub fn export_all_zip(
    conn: &Connection,
    dest_zip: &Path,
    include_deleted: bool,
) -> Result<ExportReport> {
    export_all_zip_with_policy(conn, dest_zip, include_deleted, ExistingFile::Replace)
}

pub fn export_all_zip_with_policy(
    conn: &Connection,
    dest_zip: &Path,
    include_deleted: bool,
    existing: ExistingFile,
) -> Result<ExportReport> {
    atomic_export(dest_zip, existing, conn, |out| {
        let mut zip = StoredZip {
            out,
            directory: Vec::new(),
            entries: 0,
        };
        let mut used = HashSet::new();
        let mut notes = Vec::new();
        // One SELECT pins content, metadata and version counts to the same WAL snapshot.
        let mut stmt = conn.prepare("SELECT id,title,content,revision,updated_at,starred,deleted_at,
            (SELECT count(*) FROM versions WHERE note_id=notes.id) FROM notes WHERE deleted_at IS NULL OR ?1 ORDER BY id").map_err(err)?;
        let mut rows = stmt.query([include_deleted]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let id: String = row.get(0).map_err(err)?;
            let title: String = row.get(1).map_err(err)?;
            let content: &str = row.get_ref(2).map_err(err)?.as_str().map_err(err)?;
            let deleted_at: Option<i64> = row.get(6).map_err(err)?;
            let filename = archive_name(&title, &id, deleted_at.is_some(), &mut used);
            zip.entry(&filename, content.as_bytes())?;
            notes.push(serde_json::json!({ "id":id,"title":title,"filename":filename,
                "revision":row.get::<_,i64>(3).map_err(err)?, "updated_at":row.get::<_,i64>(4).map_err(err)?,
                "starred":row.get::<_,bool>(5).map_err(err)?, "deleted_at":deleted_at,"versions_count":row.get::<_,i64>(7).map_err(err)?
            }));
        }
        let count = notes.len() as i64;
        zip.entry(
            "manifest.json",
            &serde_json::to_vec_pretty(&serde_json::json!({"notes":notes})).map_err(err)?,
        )?;
        zip.finish()?;
        Ok(count)
    })
}

// FIPS 180-4 SHA-256. Process one block at a time so digest memory is independent of DB size.
fn sha256_reader(input: impl Read, cancel: Option<&AtomicBool>) -> Result<String> {
    let mut input = BufReader::new(input);
    let mut state = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut block = [0; 64];
    let mut len = 0u64;
    loop {
        if len.is_multiple_of(64 * 1024) {
            cancelled(cancel)?;
        }
        let mut used = 0;
        while used < 64 {
            match input.read(&mut block[used..]) {
                Ok(0) => break,
                Ok(n) => used += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(err(e)),
            }
        }
        len = len.wrapping_add(used as u64);
        if used == 64 {
            sha256_block(&mut state, &block);
            continue;
        }
        block[used] = 0x80;
        block[used + 1..].fill(0);
        if used >= 56 {
            sha256_block(&mut state, &block);
            block.fill(0);
        }
        block[56..].copy_from_slice(&len.wrapping_mul(8).to_be_bytes());
        sha256_block(&mut state, &block);
        break;
    }
    Ok(state.iter().map(|word| format!("{word:08x}")).collect())
}
fn sha256_block(state: &mut [u32; 8], block: &[u8; 64]) {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut w = [0u32; 64];
    for (i, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
        w[i] = u32::from_be_bytes(*chunk);
    }
    for i in 16..64 {
        let x = w[i - 15];
        let y = w[i - 2];
        w[i] = w[i - 16]
            .wrapping_add(x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3))
            .wrapping_add(w[i - 7])
            .wrapping_add(y.rotate_right(17) ^ y.rotate_right(19) ^ (y >> 10));
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let t1 = h
            .wrapping_add(s1)
            .wrapping_add((e & f) ^ (!e & g))
            .wrapping_add(K[i])
            .wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let t2 = s0.wrapping_add((a & b) ^ (a & c) ^ (b & c));
        [a, b, c, d, e, f, g, h] = [t1.wrapping_add(t2), a, b, c, d.wrapping_add(t1), e, f, g];
    }
    for (word, n) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *word = word.wrapping_add(n);
    }
}
