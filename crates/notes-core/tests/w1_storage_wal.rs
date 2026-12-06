use futures_executor::block_on;
use notes_core::{compute_title_and_preview, sqlite_version_tuple, Database, Request, Store};
use rusqlite::{types::Value as SqlValue, Connection, ErrorCode};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tempfile::tempdir;

const V1_COLUMNS: &str = "id,content,revision,updated_at,deleted_at,selection_start,selection_end";

fn v1_file(path: &Path) -> Connection {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
        CREATE TABLE notes (id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL, deleted_at INTEGER, selection_start INTEGER NOT NULL DEFAULT 0,
            selection_end INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL REFERENCES notes(id),
            content TEXT NOT NULL, created_at INTEGER NOT NULL, reason TEXT NOT NULL);
        CREATE INDEX versions_note ON versions(note_id, id DESC);
        CREATE INDEX notes_updated ON notes(deleted_at, updated_at DESC);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version=1;
        INSERT INTO notes VALUES ('a','  税 📝  ' || char(13,10) || '发票' || char(10,10) || 'END',12,200,NULL,3,5),
            ('b',char(10) || 'trashed 📝',9,140,150,6,7), ('c','recent',1,300,NULL,0,0);
        INSERT INTO versions VALUES (2,'a','first',110,'create'), (8,'b','trashed',130,'delete');
        INSERT INTO settings VALUES ('active_id','a'),('theme','dark'),('custom','extra');").unwrap();
    conn
}

fn rows(conn: &Connection, sql: &str) -> Vec<Vec<SqlValue>> {
    let mut stmt = conn.prepare(sql).unwrap();
    let columns = stmt.column_count();
    stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn original_data(conn: &Connection) -> Vec<Vec<Vec<SqlValue>>> {
    [
        format!("SELECT {V1_COLUMNS} FROM notes ORDER BY id"),
        "SELECT * FROM versions ORDER BY id".into(),
        "SELECT * FROM settings ORDER BY key".into(),
        "SELECT * FROM sqlite_sequence ORDER BY name".into(),
    ]
    .iter()
    .map(|sql| rows(conn, sql))
    .collect()
}

#[test]
fn sqlite_version_is_at_least_3_51_3() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(&dir.path().join("notes.db")).unwrap();
    let version = s.sqlite_version().unwrap();
    let v: Vec<u32> = version.split('.').map(|n| n.parse().unwrap()).collect();
    assert_eq!(v.len(), 3);
    assert_eq!((v[0], v[1], v[2]), sqlite_version_tuple());
    assert!(sqlite_version_tuple() >= (3, 51, 3), "{version}");
    assert_eq!(
        s.dispatch(Request::DbInfo).unwrap(),
        json!({"sqlite_version":version,"schema_version":2})
    );
    println!("SELECT sqlite_version() = {version}");
}

#[test]
fn v1_to_v2_migration_creates_verified_v1_rollback_backup_and_preserves_metadata() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let source = v1_file(&path); // Keep committed v1 pages in the live WAL throughout backup.
    let original = original_data(&source);
    let backup_path = dir.path().join("notes.db.v1.bak");
    let s = Store::open(&path).unwrap();
    let backup = Store::open_readonly(&backup_path).unwrap();
    assert_eq!(
        rows(&backup, "PRAGMA quick_check"),
        vec![vec![SqlValue::Text("ok".into())]]
    );
    assert_eq!(
        rows(&backup, "PRAGMA user_version"),
        vec![vec![SqlValue::Integer(1)]]
    );
    let columns: String = backup
        .query_row(
            "SELECT group_concat(name, ',') FROM pragma_table_info('notes')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(columns, V1_COLUMNS);
    assert_eq!(original_data(&backup), original);
    assert_eq!(original_data(&source), original);
    assert_eq!(
        rows(&source, "PRAGMA user_version"),
        vec![vec![SqlValue::Integer(2)]]
    );
    assert_eq!(
        rows(
            &source,
            "SELECT count(*) FROM sqlite_schema WHERE type='index' AND name='notes_order'"
        ),
        vec![vec![SqlValue::Integer(1)]]
    );
    let live = s.list("", false).unwrap();
    assert_eq!(
        live.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
        ["c", "a"]
    );
    assert_eq!((&*live[1].title, &*live[1].preview), ("税 📝", "发票  END"));
    assert!(live.iter().all(|n| !n.starred));
    let deleted = &s.list("", true).unwrap()[0];
    assert_eq!(
        (
            &*deleted.id,
            &*deleted.title,
            &*deleted.preview,
            deleted.starred
        ),
        ("b", "未命名", "trashed 📝", false)
    );
    source
        .execute("UPDATE notes SET starred=1 WHERE id='a'", [])
        .unwrap();
    assert!(s.get("a").unwrap().starred);
    assert_eq!(s.list("", false).unwrap()[0].id, "a");
    assert!(!dir.path().join("notes.db.v1.bak.tmp").exists());
}

#[test]
fn migration_failures_leave_v1_intact_and_retry_reuses_verified_backup() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let source = v1_file(&path);
    let original = original_data(&source);
    let backup = dir.path().join("notes.db.v1.bak");
    fs::write(&backup, b"invalid existing backup").unwrap();
    assert!(Store::open(&path).err().unwrap().contains("回滚备份"));
    assert_eq!(fs::read(&backup).unwrap(), b"invalid existing backup");
    fs::remove_file(&backup).unwrap();
    let temp = dir.path().join("notes.db.v1.bak.tmp");
    fs::create_dir(&temp).unwrap();
    assert!(Store::open(&path).err().unwrap().contains("回滚备份"));
    assert!(!backup.exists());
    fs::remove_dir(&temp).unwrap();
    source
        .execute_batch(
            "CREATE TRIGGER reject_backfill BEFORE UPDATE ON notes
        BEGIN SELECT RAISE(ABORT,'injected migration failure'); END;",
        )
        .unwrap();
    assert!(Store::open(&path)
        .err()
        .unwrap()
        .contains("injected migration failure"));
    assert_eq!(original_data(&source), original);
    assert_eq!(
        rows(&source, "PRAGMA user_version"),
        vec![vec![SqlValue::Integer(1)]]
    );
    assert_eq!(
        source
            .prepare("SELECT * FROM notes")
            .unwrap()
            .column_count(),
        7
    );
    let rollback_bytes = fs::read(&backup).unwrap();
    source
        .execute_batch("DROP TRIGGER reject_backfill")
        .unwrap();
    Store::open(&path).unwrap();
    assert_eq!(fs::read(&backup).unwrap(), rollback_bytes);
    assert_eq!(original_data(&source), original);
    source.execute_batch("PRAGMA user_version=3").unwrap();
    assert_eq!(
        Store::open(&path).err().unwrap(),
        "数据由更高版本的随手记创建，请使用较新版本打开"
    );
}

fn list(db: &Database, query: &str) -> Value {
    block_on(db.request(Request::ListNotes {
        query: query.into(),
        deleted: false,
    }))
    .unwrap()
}

#[test]
fn wal_readonly_connection_serves_list_while_writer_commits_on_real_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let db = Database::new(path.clone());
    assert_eq!(list(&db, ""), json!([]));
    let boot = block_on(db.request(Request::Bootstrap {
        include_notes: None,
    }))
    .unwrap();
    let id = boot["active"]["id"].as_str().unwrap().to_owned();
    let text = "税AbC/发票%_📝";
    block_on(db.request(Request::SaveNote {
        id: id.clone(),
        content: text.into(),
        revision: 1,
        selection_start: 0,
        selection_end: 0,
        base_revision: None,
        writer_id: None,
    }))
    .unwrap();
    let ro = Store::open_readonly(&path).unwrap();
    assert_eq!(
        ro.execute("DELETE FROM notes", [])
            .unwrap_err()
            .sqlite_error_code(),
        Some(ErrorCode::ReadOnly)
    );
    block_on(db.read_call(|conn| {
        assert_eq!(thread::current().name(), Some("notes-reader"));
        assert_eq!(
            rows(conn, "PRAGMA query_only"),
            vec![vec![SqlValue::Integer(1)]]
        );
        assert_eq!(
            rows(conn, "PRAGMA busy_timeout"),
            vec![vec![SqlValue::Integer(3000)]]
        );
        assert_eq!(
            rows(conn, "PRAGMA journal_mode"),
            vec![vec![SqlValue::Text("wal".into())]]
        );
        Ok(())
    }))
    .unwrap();

    let (entered, waiting) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let writer_db = db.clone();
    let writer_id = id.clone();
    let writer = thread::spawn(move || {
        block_on(writer_db.call(move |store| {
            assert_eq!(thread::current().name(), Some("notes-storage"));
            entered.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(10))
                .expect("ListNotes queued behind writer");
            for revision in 2..=65 {
                store.save(&writer_id, &format!("{text} {revision}"), revision, 0, 0)?;
            }
            Ok(())
        }))
        .unwrap();
    });
    waiting.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(list(&db, "税")[0]["id"], id);
    release.send(()).unwrap();
    for _ in 0..12 {
        for query in ["税", "发票", "📝", "税aBc/", "%_"] {
            let hits = list(&db, query);
            assert_eq!(hits.as_array().unwrap().len(), 1);
            assert_eq!(hits[0]["id"], id);
        }
        assert_eq!(list(&db, "税%发票"), json!([]));
    }
    writer.join().unwrap();
    assert_eq!(list(&db, "65")[0]["id"], id);
}

#[test]
fn read_before_bootstrap_recovers_from_initial_writer_open_failure() {
    let dir = tempdir().unwrap();
    let parent = dir.path().join("data");
    fs::write(&parent, "not a directory").unwrap();
    let path = parent.join("notes.db");
    let db = Database::new(path.clone());
    let request = || Request::ListNotes {
        query: String::new(),
        deleted: false,
    };
    assert!(block_on(db.request(request())).is_err());
    fs::remove_file(&parent).unwrap();
    assert_eq!(list(&db, ""), json!([]));
}

#[cfg(unix)] // Unix supports renaming a directory containing open SQLite handles.
#[test]
fn reader_retries_its_own_open_after_writer_is_ready() {
    let dir = tempdir().unwrap();
    let parent = dir.path().join("data");
    let path = parent.join("notes.db");
    let request = || Request::ListNotes {
        query: String::new(),
        deleted: false,
    };
    let db = Database::new(path.clone());
    block_on(db.request(Request::Bootstrap {
        include_notes: None,
    }))
    .unwrap();
    // Hide the whole directory (including WAL sidecars) before the reader's first open.
    let hidden = dir.path().join("moved");
    fs::rename(&parent, &hidden).unwrap();
    assert!(block_on(db.request(request())).is_err());
    fs::rename(hidden, parent).unwrap();
    assert_eq!(list(&db, "").as_array().unwrap().len(), 1);
}

#[test]
fn bounded_preview_and_single_bootstrap_scan() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(&dir.path().join("notes.db")).unwrap();
    let boot = s
        .dispatch(Request::Bootstrap {
            include_notes: None,
        })
        .unwrap();
    let id = boot["active"]["id"].as_str().unwrap();
    let title = "税".repeat(80);
    let content = format!("  {title}📝  \r\n{}", "发票📝\r\n\n".repeat(16_384));
    assert!(content.len() >= 200 * 1024);
    let preview: String = "发票📝  ".repeat(20);
    let start = Instant::now();
    assert_eq!(
        compute_title_and_preview(&content),
        (title.clone(), preview.clone())
    );
    s.save(id, &content, 1, 0, 0).unwrap();
    let boot = s
        .dispatch(Request::Bootstrap {
            include_notes: None,
        })
        .unwrap();
    let summaries = boot["notes"].as_array().unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0]["title"], title);
    assert_eq!(summaries[0]["preview"], preview);
    assert_eq!(s.list("", false).unwrap()[0].preview, preview);
    println!(
        "{} bytes, save + bootstrap + list: {:?}",
        content.len(),
        start.elapsed()
    );
    for input in [
        "",
        "\n",
        "\r\n\r\n",
        "   \nx",
        "a\n\n\nx\r",
        "x\n\r\r\n\nz\n",
        "a\n\n\r\n",
    ] {
        let expected = input.lines().skip(1).collect::<Vec<_>>().join(" ");
        assert_eq!(compute_title_and_preview(input).1, expected);
    }
}

#[test]
fn restore_refreshes_summary_and_legacy_json_defaults_to_unstarred() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    let id = store.create().unwrap().id;
    store.save(&id, "old\npreview", 1, 0, 0).unwrap();
    store
        .dispatch(Request::Snapshot {
            id: id.clone(),
            revision: Some(1),
            reason: "history".into(),
        })
        .unwrap();
    let versions = store
        .dispatch(Request::ListVersions { id: id.clone() })
        .unwrap();
    store.save(&id, "new\nchanged", 2, 0, 0).unwrap();
    let mut restored = store
        .dispatch(Request::RestoreVersion {
            id,
            version_id: versions[0]["id"].as_i64().unwrap(),
            expected_revision: 2,
        })
        .unwrap();
    let mut summary = store
        .dispatch(Request::ListNotes {
            query: "".into(),
            deleted: false,
        })
        .unwrap()[0]
        .take();
    assert_eq!(summary["title"], "old");
    assert_eq!(summary["preview"], "preview");
    restored.as_object_mut().unwrap().remove("starred");
    summary.as_object_mut().unwrap().remove("starred");
    assert!(
        !serde_json::from_value::<notes_core::Note>(restored)
            .unwrap()
            .starred
    );
    assert!(
        !serde_json::from_value::<notes_core::Summary>(summary)
            .unwrap()
            .starred
    );
}
