use super::{err, Result};
use crate::{compute_title_and_preview, Note};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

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
    /// One ID per created or changed note, in input order.
    pub imported_ids: Vec<String>,
    /// Inputs that left both the note and its history unchanged.
    pub skipped: usize,
    /// Changed existing notes, already included in imported_ids.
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

fn full_first_line(content: &str) -> &str {
    content.split('\n').next().unwrap_or("").trim()
}

#[derive(Default)]
struct LiveNotes<'a> {
    // The original conflict order is newest updated_at, then smallest id.
    // Keyed by the complete trimmed first line (not the 80-char display title).
    titles: HashMap<String, (i64, String)>,
    exact: HashSet<&'a str>,
}

impl<'a> LiveNotes<'a> {
    fn load(
        conn: &Connection,
        files: &'a [ImportInput],
        policy: ImportConflictPolicy,
    ) -> Result<Self> {
        let mut index = Self::default();
        if files.is_empty() || matches!(policy, ImportConflictPolicy::CreateNew) {
            return Ok(index);
        }
        // Borrow matching input bodies and first lines so index memory stays O(|files|).
        let requested: HashSet<_> = files.iter().map(|f| f.content.as_str()).collect();
        let requested_titles: HashSet<_> = files
            .iter()
            .map(|f| full_first_line(&f.content))
            .filter(|t| !t.is_empty())
            .collect();
        let mut stmt = conn
            .prepare("SELECT id,updated_at,content FROM notes WHERE deleted_at IS NULL")
            .map_err(err)?;
        let mut rows = stmt.query([]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let body = row.get_ref(2).map_err(err)?.as_str().map_err(err)?;
            if let Some(&matching) = requested.get(body) {
                index.exact.insert(matching);
            }
            let title_key = full_first_line(body);
            if !title_key.is_empty() && requested_titles.contains(title_key) {
                let id: String = row.get(0).map_err(err)?;
                let time: i64 = row.get(1).map_err(err)?;
                let newer = index.titles.get(title_key).is_none_or(|(prev, other)| {
                    time > *prev || (time == *prev && id < *other)
                });
                if newer {
                    index.titles.insert(title_key.to_string(), (time, id));
                }
            }
        }
        Ok(index)
    }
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
    let mut live = LiveNotes::load(&tx, files, policy)?;
    for file in files {
        let ext = Path::new(&file.filename)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if !ext.eq_ignore_ascii_case("md") && !ext.eq_ignore_ascii_case("txt") {
            return Err(format!("仅支持 .md 和 .txt：{}", file.filename));
        }
        let (title, preview) = compute_title_and_preview(&file.content);
        let title_key = full_first_line(&file.content);
        let titled = !title_key.is_empty();
        let existing = live.titles.get(title_key).filter(|_| titled);
        let exact = live.exact.contains(file.content.as_str());
        match policy {
            ImportConflictPolicy::CreateNew => (),
            ImportConflictPolicy::SkipDuplicate if exact || existing.is_some() => {
                report.skipped += 1;
                continue;
            }
            ImportConflictPolicy::SkipDuplicate => (),
            ImportConflictPolicy::OverwriteByTitle => {
                if !titled && exact {
                    report.skipped += 1;
                    continue;
                }
                if let Some((_, id)) = existing {
                    // Probe the chosen primary key: earlier inputs may have changed its content.
                    let identical: bool = tx
                        .query_row(
                            "SELECT content=?2 FROM notes WHERE id=?1",
                            params![id, file.content],
                            |r| r.get(0),
                        )
                        .map_err(err)?;
                    if identical {
                        report.skipped += 1;
                        continue;
                    }
                    record_snapshot(&tx, id, "before_import")?;
                    tx.execute(
                        "UPDATE notes SET content=?2,title=?3,preview=?4,revision=revision+1,
                        updated_at=max(CAST(unixepoch('subsec')*1000 AS INTEGER),updated_at+1),
                        selection_start=0,selection_end=0 WHERE id=?1",
                        params![id, file.content, title, preview],
                    )
                    .map_err(err)?;
                    record_snapshot(&tx, id, "import")?;
                    report.imported_ids.push(id.clone());
                    report.overwritten += 1;
                    continue;
                }
            }
        }
        let note = new_note(&tx, &file.content, "import")?;
        if !matches!(policy, ImportConflictPolicy::CreateNew) {
            live.exact.insert(&file.content);
            if titled {
                live.titles
                    .insert(title_key.to_string(), (note.updated_at, note.id.clone()));
            }
        }
        report.imported_ids.push(note.id);
    }
    tx.commit().map_err(err)?;
    Ok(report)
}
