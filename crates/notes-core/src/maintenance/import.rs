use super::{err, Result};
use crate::{compute_title_and_preview, Note};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::path::Path;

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

pub(super) fn new_note(conn: &Connection, content: &str, reason: &str) -> Result<Note> {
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
