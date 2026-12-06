use super::{
    atomic_fs::{free_space, size_if_present, suffix},
    checks, counts, err,
    import::new_note,
    scalar, Result,
};
use crate::Note;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct TrashToken {
    pub id: String,
    pub deleted_at: i64,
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

#[derive(Debug, Default, Serialize)]
pub struct PurgeReport {
    pub purged_notes: usize,
    pub purged_versions: usize,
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
    let (id, updated_at) = new_note(&tx, &content, "restore_as_new")?;
    tx.execute(
        "INSERT INTO settings(key,value) VALUES('active_id',?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [&id],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(Note {
        id,
        updated_at,
        content,
        revision: 0,
        deleted_at: None,
        selection_start: 0,
        selection_end: 0,
        starred: false,
    })
}

fn purge(conn: &Connection, targets: &[(&str, Option<i64>)]) -> Result<PurgeReport> {
    let mut report = PurgeReport::default();
    for &(id, expected_deleted_at) in targets {
        let deleted_at: Option<i64> = conn
            .query_row("SELECT deleted_at FROM notes WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(err)?
            .flatten();
        let Some(actual_deleted_at) = deleted_at else {
            return Err("便签不在回收站，请刷新后重试".into());
        };
        if let Some(expected) = expected_deleted_at {
            if actual_deleted_at != expected {
                return Err("回收站内容已更改，请重新确认".into());
            }
        }
        report.purged_versions += conn
            .execute("DELETE FROM versions WHERE note_id=?1", [id])
            .map_err(err)?;
        report.purged_notes += conn
            .execute(
                "DELETE FROM notes WHERE id=?1 AND deleted_at=?2",
                params![id, actual_deleted_at],
            )
            .map_err(err)?;
    }
    Ok(report)
}
pub fn purge_trashed_note(conn: &mut Connection, id: &str) -> Result<PurgeReport> {
    purge_trashed_note_checked(conn, id, None)
}
pub fn purge_trashed_note_checked(
    conn: &mut Connection,
    id: &str,
    expected_deleted_at: Option<i64>,
) -> Result<PurgeReport> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let report = purge(&tx, &[(id, expected_deleted_at)])?;
    tx.commit().map_err(err)?;
    Ok(report)
}
pub fn empty_trash(conn: &mut Connection, expected_ids: &[String]) -> Result<PurgeReport> {
    empty_trash_checked(conn, expected_ids, None)
}
pub fn validate_trash_tokens(ids: &[String], tokens: &[TrashToken]) -> Result<()> {
    let mut pending: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if pending.len() != ids.len()
        || ids.len() != tokens.len()
        || !tokens.iter().all(|t| pending.remove(t.id.as_str()))
    {
        return Err("回收站内容已更改，请重新确认".into());
    }
    Ok(())
}

pub fn empty_trash_checked(
    conn: &mut Connection,
    expected_ids: &[String],
    expected_tokens: Option<&[TrashToken]>,
) -> Result<PurgeReport> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let actual = tx
        .prepare("SELECT id, deleted_at FROM notes WHERE deleted_at IS NOT NULL")
        .map_err(err)?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    if let Some(tokens) = expected_tokens {
        validate_trash_tokens(expected_ids, tokens)?;
        let expected: HashMap<_, _> = tokens
            .iter()
            .map(|t| (t.id.as_str(), t.deleted_at))
            .collect();
        if actual.len() != expected.len()
            || actual
                .iter()
                .any(|(id, ts)| expected.get(id.as_str()) != Some(ts))
        {
            return Err("回收站内容已更改，请重新确认".into());
        }
        let targets: Vec<(&str, Option<i64>)> = tokens
            .iter()
            .map(|t| (t.id.as_str(), Some(t.deleted_at)))
            .collect();
        let report = purge(&tx, &targets)?;
        tx.commit().map_err(err)?;
        return Ok(report);
    }
    let expected = expected_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    if actual.len() != expected.len()
        || actual.iter().any(|(id, _)| !expected.contains(id.as_str()))
    {
        return Err("回收站内容已更改，请重新确认".into());
    }
    let targets: Vec<(&str, Option<i64>)> = expected.into_iter().map(|id| (id, None)).collect();
    let report = purge(&tx, &targets)?;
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

pub fn vacuum_database(
    conn: &mut Connection,
    db_path: &Path,
    available_disk_bytes: Option<u64>,
) -> Result<VacuumReport> {
    let db_bytes = fs::metadata(db_path).map_err(err)?.len();
    let before_bytes = db_bytes.saturating_add(size_if_present(&suffix(db_path, "-wal"))?);
    let required = before_bytes.saturating_mul(22) / 10 + 4 * 1024 * 1024;
    let available = match available_disk_bytes {
        Some(n) => n,
        None => free_space(db_path)?,
    };
    if available < required {
        return Err(format!(
            "磁盘空间不足：需要 {required} 字节，可用 {available} 字节"
        ));
    }
    let checkpoint = |conn: &Connection| -> Result<()> {
        let busy: i64 = scalar(conn, "PRAGMA wal_checkpoint(TRUNCATE)")?;
        if busy != 0 {
            return Err("数据库正被读取，无法截断 WAL".into());
        }
        Ok(())
    };
    checkpoint(conn)?;
    conn.execute_batch("VACUUM").map_err(err)?;
    // VACUUM has committed. A new reader can now legitimately pin the compacted WAL.
    if checkpoint(conn).is_err() {
        let _ = scalar::<i64>(conn, "PRAGMA wal_checkpoint(PASSIVE)");
    }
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
