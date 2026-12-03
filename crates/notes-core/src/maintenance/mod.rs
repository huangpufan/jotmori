//! File operations run outside the write actor; mutations receive its connection.

mod atomic_fs;
mod auto_backup;
mod backup;
mod export;
mod hygiene;
mod import;

pub use atomic_fs::ExistingFile;
pub(crate) use atomic_fs::Temp;
#[cfg(windows)]
pub use atomic_fs::windows_name_eq;
pub use auto_backup::{list_backups, run_rolling_backup, BackupEntry};
pub use backup::{
    hot_backup, hot_backup_with_policy, restore_backup_to_dir, BackupReport, RestoreReport,
};
pub use export::{
    export_all_zip, export_all_zip_with_policy, export_note_markdown,
    export_note_markdown_with_policy, ExportReport,
};
pub use hygiene::{
    empty_trash, empty_trash_checked, integrity_check, purge_trashed_note,
    purge_trashed_note_checked, restore_version_as_new_note, vacuum_database, IntegrityReport,
    PurgeReport, TrashToken, VacuumReport,
};
pub use import::{import_files, ImportConflictPolicy, ImportInput, ImportReport};

use rusqlite::Connection;
use std::fmt::Display;

type Result<T> = std::result::Result<T, String>;
fn err(e: impl Display) -> String {
    e.to_string()
}

fn scalar<T: rusqlite::types::FromSql>(conn: &Connection, sql: &str) -> Result<T> {
    conn.query_row(sql, [], |r| r.get(0)).map_err(err)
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
