use super::{
    atomic_fs::{no_sidecars, protect_source, publish_new, suffix, Temp},
    checks, counts, err, scalar, ExistingFile, Result,
};
use crate::Store;
use rusqlite::{
    backup::{Backup, StepResult},
    Connection,
};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{self, BufReader, Read},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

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
    pub sha256: String,
    pub db_path: PathBuf,
    pub notes_count: i64,
    pub versions_count: i64,
    pub schema_version: i64,
}

pub(super) fn validate(conn: &Connection) -> Result<(String, bool)> {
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
    verified_backup(src_db, dest_db, pages_per_step, cancel, existing, None)
}

pub(super) fn verified_backup(
    src_db: &Path,
    dest_db: &Path,
    pages_per_step: i32,
    cancel: Option<&AtomicBool>,
    existing: ExistingFile,
    application_id: Option<u32>,
) -> Result<BackupReport> {
    let src = Store::open_readonly(src_db)?;
    cancelled(cancel)?;
    protect_source(src_db, dest_db)?;
    no_sidecars(dest_db)?;
    let (temp, file) = Temp::create(dest_db)?;
    drop(file);
    let mut dst = Connection::open(&temp.0).map_err(err)?;
    copy_snapshot(&src, &mut dst, pages_per_step, cancel)?;
    if let Some(id) = application_id {
        dst.pragma_update(None, "application_id", id).map_err(err)?;
    }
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

// Exercise the same INSERT, snapshot and settings upsert as CreateNote. Deleting and
// reinserting the private snapshot distinguishes AUTOINCREMENT from rowid reuse.
fn probe_writes(conn: &mut Connection) -> Result<()> {
    let mut probe = conn.savepoint().map_err(err)?;
    let identity: bool = scalar(
        &probe,
        "SELECT
        (SELECT group_concat(name) FROM pragma_table_info('notes') WHERE pk > 0) IS 'id'
        AND EXISTS (SELECT 1 FROM pragma_foreign_key_list('versions')
           WHERE [table]='notes' AND [from]='note_id' AND [to]='id')",
    )?;
    if !identity {
        return Err("备份缺少便签主键或版本外键".into());
    }
    let note = crate::store::insert_note(&probe)?;
    crate::store::set_active(&probe, &note.id)?;
    let updated = probe
        .execute(
            "UPDATE notes SET content=?1, revision=?2, updated_at=?3, selection_start=?4,
             selection_end=?5, title=?6, preview=?7 WHERE id=?8 AND revision<?2",
            rusqlite::params!["probe", 1_i64, 1_i64, 5_i64, 5_i64, "probe", "", &note.id],
        )
        .map_err(err)?;
    let readback: (String, i64) = probe
        .query_row(
            "SELECT content, revision FROM notes WHERE id=?1",
            [&note.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    if updated != 1 || readback.0 != "probe" || readback.1 != 1 {
        return Err("备份无法正常保存正文更新".into());
    }
    let first: i64 = probe
        .query_row(
            "DELETE FROM versions WHERE note_id=?1 RETURNING id",
            [&note.id],
            |r| r.get(0),
        )
        .map_err(err)?;
    let next: i64 = probe
        .query_row(
            "INSERT INTO versions(note_id,content,created_at,reason)
        VALUES(?1,'',0,'create') RETURNING id",
            [&note.id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if next <= first {
        return Err("备份的历史版本编号不能单调递增".into());
    }
    probe.rollback().map_err(err)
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
    let (temp, file) = Temp::create(&db_path)?;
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
    let rollback_cleanup = Temp(suffix(&temp.0, ".v1.bak"));
    {
        let mut store = Store::open(&temp.0)?;
        store.settings()?;
        store.list("", false)?;
        probe_writes(store.conn_mut())?;
    }
    let staged = Connection::open(&temp.0).map_err(err)?;
    staged
        .execute_batch("PRAGMA journal_mode=DELETE")
        .map_err(err)?;
    validate(&staged)?;
    let (notes_count, versions_count) = counts(&staged)?;
    let schema_version = scalar(&staged, "PRAGMA user_version")?;
    if scalar::<i64>(&staged, "PRAGMA application_id")? == i64::from(super::auto_backup::AUTO_ID) {
        staged
            .pragma_update(None, "application_id", 0)
            .map_err(err)?;
    }
    staged.close().map_err(|(_, e)| err(e))?;
    drop(rollback_cleanup);
    let sha256 = sha256_reader(File::open(&temp.0).map_err(err)?, None)?;
    publish_new(temp, &db_path)?;
    Ok(RestoreReport {
        sha256,
        db_path,
        notes_count,
        versions_count,
        schema_version,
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
