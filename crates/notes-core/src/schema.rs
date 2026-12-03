use crate::maintenance::{ExistingFile, Temp};
use crate::store::{compute_title_and_preview, db_error, Result, Store};
use rusqlite::{
    backup::{Backup, StepResult},
    params, Connection, TransactionBehavior,
};
use std::path::Path;

const NEWER_SCHEMA: &str = "数据由更高版本的随手记创建，请使用较新版本打开";

const CREATE_TABLES: &str = "
    CREATE TABLE notes (
        id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, deleted_at INTEGER, selection_start INTEGER NOT NULL DEFAULT 0,
        selection_end INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '');
    CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL REFERENCES notes(id),
        content TEXT NOT NULL, created_at INTEGER NOT NULL, reason TEXT NOT NULL);
    CREATE INDEX versions_note ON versions(note_id, id DESC);
    CREATE INDEX notes_updated ON notes(deleted_at, updated_at DESC);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);";

pub(super) fn version(conn: &Connection) -> Result<i64> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(db_error)
}

pub(super) fn initialize(conn: &mut Connection, path: &Path) -> Result<()> {
    // The common case needs no write reservation.
    match version(conn)? {
        0 | 1 => (),
        2 => return Ok(()),
        _ => return Err(NEWER_SCHEMA.into()),
    }
    let mut guard = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let current = version(&guard)?;
    match current {
        0 => (),
        1 => {
            // Serialize backup publishers. Keep the source fixed through backup and migration.
            rollback_backup(path).map_err(|e| format!("无法验证 v1 回滚备份，迁移已停止：{e}"))?;
        }
        2 => return Ok(()),
        _ => return Err(NEWER_SCHEMA.into()),
    }

    // Start the DDL transaction only after publication of the verified v1 backup.
    let ddl = guard.savepoint().map_err(db_error)?;
    if current == 0 {
        ddl.execute_batch(CREATE_TABLES).map_err(db_error)?;
    } else {
        backfill(&ddl)?;
    }
    ddl.execute_batch("CREATE INDEX IF NOT EXISTS notes_order ON notes(deleted_at, starred DESC, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS notes_trash_updated ON notes(updated_at DESC, id) WHERE deleted_at IS NOT NULL;
        PRAGMA user_version=2;").map_err(db_error)?;
    ddl.commit().map_err(db_error)?;
    guard.commit().map_err(db_error)
}

fn backfill(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE notes ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE notes ADD COLUMN title TEXT NOT NULL DEFAULT '';
        ALTER TABLE notes ADD COLUMN preview TEXT NOT NULL DEFAULT '';",
    )
    .map_err(db_error)?;
    // Finish enumerating rowids before updating the table. Hold just one body at a time.
    let ids = tx
        .prepare("SELECT rowid FROM notes")
        .map_err(db_error)?
        .query_map([], |row| row.get::<_, i64>(0))
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let mut read = tx
        .prepare("SELECT content FROM notes WHERE rowid=?1")
        .map_err(db_error)?;
    let mut write = tx
        .prepare("UPDATE notes SET title=?1, preview=?2 WHERE rowid=?3")
        .map_err(db_error)?;
    for id in ids {
        let content: String = read.query_row([id], |row| row.get(0)).map_err(db_error)?;
        let (title, preview) = compute_title_and_preview(&content);
        write
            .execute(params![title, preview, id])
            .map_err(db_error)?;
    }
    Ok(())
}

// initialize holds the live database's IMMEDIATE transaction through migration.
fn same_v1_rows(live: &Connection, backup: &Connection) -> rusqlite::Result<bool> {
    for query in [
        "SELECT * FROM notes ORDER BY id",
        "SELECT * FROM versions ORDER BY id",
        "SELECT * FROM settings ORDER BY key",
    ] {
        let mut left = live.prepare(query)?;
        let mut right = backup.prepare(query)?;
        let columns = left.column_count();
        if columns != right.column_count() {
            return Ok(false);
        }
        let mut left = left.query([])?;
        let mut right = right.query([])?;
        loop {
            match (left.next()?, right.next()?) {
                (Some(a), Some(b)) => {
                    for col in 0..columns {
                        if a.get_ref(col)? != b.get_ref(col)? {
                            return Ok(false);
                        }
                    }
                }
                (None, None) => break,
                _ => return Ok(false),
            }
        }
    }
    Ok(true)
}

fn rollback_backup(path: &Path) -> Result<()> {
    let backup = path.with_added_extension("v1.bak");
    if backup.try_exists().map_err(|e| e.to_string())? {
        let existing = Store::open_readonly(&backup)?;
        verify_backup(&existing)?;
        if same_v1_rows(&Store::open_readonly(path)?, &existing).map_err(db_error)? {
            return Ok(());
        }
    }
    // A legacy staging file can be left by an interrupted migration. A directory
    // in that reserved slot was never created by the migrator and still signals a layout error.
    if backup.with_added_extension("tmp").is_dir() {
        return Err("旧迁移暂存路径为目录".into());
    }
    let (temp, file) = Temp::create(&backup)?;
    drop(file);
    let source = Store::open_readonly(path)?;
    let mut dest = Connection::open(&temp.0).map_err(db_error)?;
    let step = Backup::new(&source, &mut dest)
        .map_err(db_error)?
        .step(-1)
        .map_err(db_error)?;
    if step != StepResult::Done {
        return Err(format!("SQLite 备份未完成（{step:?}）"));
    }
    // Publish a self-contained main file, regardless of the source journal mode.
    dest.execute_batch("PRAGMA journal_mode=DELETE")
        .map_err(db_error)?;
    verify_backup(&dest)?;
    dest.close().map_err(|(_, e)| db_error(e))?;
    temp.publish(&backup, ExistingFile::Replace)
}

fn verify_backup(conn: &Connection) -> Result<()> {
    let check: String = conn
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(db_error)?;
    if check != "ok" || version(conn)? != 1 {
        return Err(format!(
            "备份必须为完整的 v1 数据库（quick_check: {check}）"
        ));
    }
    Ok(())
}
