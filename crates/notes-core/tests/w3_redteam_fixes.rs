use notes_core::{
    maintenance::{self, ExistingFile},
    search::{search_history, search_notes, SearchParams},
    Store,
};
use rusqlite::{params, Connection};
use std::fs;
use tempfile::tempdir;

#[test]
fn embedded_nul_searches_verify_candidates_in_lists_live_hits_and_history() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let store = Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    for query in ["text", "ix", "k", "ik", "kite"] {
        db.execute("DELETE FROM versions", []).unwrap();
        db.execute("DELETE FROM notes", []).unwrap();
        for (id, content) in [("hit", format!("A\0{query}")), ("miss", "A\0zzz".into())] {
            db.execute(
                "INSERT INTO notes(id,content,updated_at) VALUES(?1,?2,1)",
                params![id, content],
            )
            .unwrap();
            db.execute(
                "INSERT INTO versions(note_id,content,created_at,reason) VALUES(?1,?2,1,'create')",
                params![id, content],
            )
            .unwrap();
        }
        let list = store.list(query, false).unwrap();
        assert_eq!(
            list.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            ["hit"],
            "{query}"
        );
        let hits = search_notes(
            &db,
            &SearchParams {
                query: query.into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1, "{query}");
        assert_eq!(hits[0].id, "hit");
        assert_eq!(hits[0].match_start_utf16, 2);
        let history = search_history(&db, query, 10, None).unwrap().hits;
        assert_eq!(history.len(), 1, "{query}");
        assert_eq!(history[0].note_id, "hit");
        assert_eq!(history[0].matched_text, query);
        assert!(history[0].still_in_current);
    }
}

#[test]
fn migration_retry_refreshes_rollback_when_any_v1_table_changed() {
    for (edit, read) in [
        (
            "UPDATE notes SET selection_end=7",
            "SELECT selection_end FROM notes",
        ),
        (
            "UPDATE versions SET created_at=7",
            "SELECT created_at FROM versions",
        ),
        (
            "INSERT INTO settings VALUES('new','dark')",
            "SELECT value FROM settings WHERE key='new'",
        ),
        ("DELETE FROM settings", "SELECT count(*) FROM settings"),
    ] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("notes.db");
        let live = Connection::open(&path).unwrap();
        live.execute_batch("PRAGMA journal_mode=WAL; PRAGMA user_version=1;
            CREATE TABLE notes(id TEXT PRIMARY KEY, content TEXT, revision INTEGER, updated_at INTEGER, deleted_at INTEGER, selection_start INTEGER, selection_end INTEGER);
            CREATE TABLE versions(id INTEGER PRIMARY KEY,note_id TEXT REFERENCES notes(id),content TEXT,created_at INTEGER,reason TEXT);
            CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            INSERT INTO notes VALUES('a','one',1,1,NULL,0,0);
            INSERT INTO versions VALUES(1,'a','one',1,'create');
            INSERT INTO settings VALUES('existing',1);
            CREATE TRIGGER stop BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT,'stop'); END;").unwrap();
        let legacy = path.with_added_extension("v1.bak.tmp");
        fs::write(&legacy, b"interrupted old-format copy").unwrap();
        assert!(Store::open(&path).err().unwrap().contains("stop"));
        let backup = path.with_added_extension("v1.bak");
        let first = fs::read(&backup).unwrap();
        live.execute_batch("DROP TRIGGER stop").unwrap();
        live.execute_batch(edit).unwrap();
        let read_changed_value = |db: &Connection| {
            db.query_row(read, [], |r| r.get::<_, rusqlite::types::Value>(0))
                .unwrap()
        };
        let expected = read_changed_value(&live);
        Store::open(&path).unwrap();
        assert_ne!(fs::read(&backup).unwrap(), first, "{edit}");
        let saved = Store::open_readonly(&backup).unwrap();
        assert_eq!(read_changed_value(&saved), expected, "{edit}");
        assert_eq!(
            saved
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(fs::read(&legacy).unwrap(), b"interrupted old-format copy");
        assert_no_staging(dir.path());
    }
}

#[test]
fn no_replace_publication_preserves_an_occupied_destination() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let id = Store::open(&path).unwrap().create().unwrap().id;
    let conn = Store::open_readonly(&path).unwrap();
    for name in ["backup.db", "note.md", "archive.zip"] {
        let dest = dir.path().join(name);
        let publish = || match name {
            "backup.db" => {
                maintenance::hot_backup_with_policy(&path, &dest, 64, None, ExistingFile::Refuse)
                    .map(|report| report.path)
            }
            "note.md" => maintenance::export_note_markdown_with_policy(
                &conn,
                &id,
                &dest,
                ExistingFile::Refuse,
            )
            .map(|report| report.path),
            _ => maintenance::export_all_zip_with_policy(&conn, &dest, false, ExistingFile::Refuse)
                .map(|report| report.path),
        };
        assert_eq!(publish().unwrap(), dest);
        // An independent owner now occupies the name selected by the IPC caller.
        fs::write(&dest, b"keep these bytes").unwrap();
        assert!(publish().is_err(), "{name}");
        assert_eq!(fs::read(&dest).unwrap(), b"keep these bytes");
        assert_no_staging(dir.path());
    }
}

fn assert_no_staging(dir: &std::path::Path) {
    for entry in dir.read_dir().unwrap() {
        let name = entry.unwrap().file_name();
        assert!(!name.to_string_lossy().starts_with(".jotmori-"), "{name:?}");
    }
}
