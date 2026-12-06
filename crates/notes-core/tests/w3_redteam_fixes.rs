use notes_core::{
    maintenance::{self, ExistingFile},
    search::{search_history, search_notes, SearchParams},
    Database, Request, Store,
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

#[test]
fn stale_editor_cannot_overwrite_confirmed_capture_on_next_keystroke() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    let cap1 = store.append_scratchpad("base").unwrap();
    let id = cap1["note"]["id"].as_str().unwrap().to_string();
    let rev1 = cap1["note"]["revision"].as_i64().unwrap();

    // Independent clipboard capture advances the scratchpad to rev1 + 1.
    let cap2 = store.append_scratchpad("captured").unwrap();
    let rev2 = cap2["note"]["revision"].as_i64().unwrap();
    assert_eq!(rev2, rev1 + 1);

    // Editor descending from rev1 attempts rev1 + 1 (same rev, different text) -> conflict.
    let first = store.save_checked(&id, "base edit1", rev1 + 1, 0, 0, Some(rev1), Some("s1"));
    assert!(first.is_err());

    // Next keystroke increments editor revision to rev1 + 2 while still descending from rev1 -> MUST conflict!
    let second = store.save_checked(&id, "base edit1!", rev1 + 2, 0, 0, Some(rev1), Some("s1"));
    assert!(second.is_err());
    assert_eq!(store.get(&id).unwrap().content, "base\n\ncaptured");

    // Pipelined saves from the same writer descending from rev2 SUCCEED.
    let ok1 = store
        .save_checked(
            &id,
            "base\n\ncaptured A",
            rev2 + 1,
            0,
            0,
            Some(rev2),
            Some("s2"),
        )
        .unwrap();
    assert_eq!(ok1["committed"], true);
    assert_eq!(ok1["wrote"], true);
    let ok2 = store
        .save_checked(
            &id,
            "base\n\ncaptured AB",
            rev2 + 2,
            0,
            0,
            Some(rev2),
            Some("s2"),
        )
        .unwrap();
    assert_eq!(ok2["committed"], true);
    assert_eq!(ok2["wrote"], true);

    for writer in ["s2", "another"] {
        assert_eq!(
            store
                .save_checked(&id, "future", rev2 + 3, 0, 0, Some(rev2 + 5), Some(writer))
                .unwrap_err(),
            "修订冲突：基线修订超前于已保存版本"
        );
    }
    // Identical replay reports committed=true, wrote=false.
    let replay = store
        .save_checked(
            &id,
            "base\n\ncaptured AB",
            rev2 + 2,
            0,
            0,
            Some(rev2 + 5),
            Some("s2"),
        )
        .unwrap();
    assert_eq!(replay["committed"], true);
    assert_eq!(replay["wrote"], false);
}

#[test]
fn stale_trash_confirmation_cannot_purge_retrashed_revision() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    let note = store.create().unwrap();
    store.save(&note.id, "v1", 1, 0, 0).unwrap();
    store
        .dispatch(Request::TrashNote {
            id: note.id.clone(),
            revision: 1,
        })
        .unwrap();
    let t1 = store.get(&note.id).unwrap().deleted_at.unwrap();

    // Restore WITHOUT editing and re-trash -> must still advance deleted_at and reject t1!
    store
        .dispatch(Request::RestoreNote {
            id: note.id.clone(),
        })
        .unwrap();
    store
        .dispatch(Request::TrashNote {
            id: note.id.clone(),
            revision: 1,
        })
        .unwrap();
    let t_no_edit = store.get(&note.id).unwrap().deleted_at.unwrap();
    assert!(
        t_no_edit > t1,
        "re-trashing without edit must advance deleted_at"
    );
    assert!(store
        .dispatch(Request::PurgeNote {
            id: note.id.clone(),
            expected_deleted_at: Some(t1),
        })
        .is_err());

    // Restore, edit to rev 2, and re-trash.
    store
        .dispatch(Request::RestoreNote {
            id: note.id.clone(),
        })
        .unwrap();
    store.save(&note.id, "v2 important", 2, 0, 0).unwrap();
    store
        .dispatch(Request::TrashNote {
            id: note.id.clone(),
            revision: 2,
        })
        .unwrap();
    let t2 = store.get(&note.id).unwrap().deleted_at.unwrap();
    assert!(t2 > t1, "re-trashing must advance deleted_at generation");

    // Stale empty_trash and purge_note using t1 MUST fail and preserve rev 2 + versions.
    assert!(store
        .dispatch(Request::EmptyTrash {
            expected_ids: vec![note.id.clone()],
            expected_tokens: Some(vec![maintenance::TrashToken {
                id: note.id.clone(),
                deleted_at: t1,
            }]),
        })
        .is_err());
    assert!(store
        .dispatch(Request::PurgeNote {
            id: note.id.clone(),
            expected_deleted_at: Some(t1),
        })
        .is_err());
    assert_eq!(store.get(&note.id).unwrap().content, "v2 important");

    for (ids, token_ids) in [
        (vec!["other"], vec![note.id.as_str()]),
        (vec![note.id.as_str(); 2], vec![note.id.as_str(); 2]),
    ] {
        let tokens = token_ids
            .into_iter()
            .map(|id| maintenance::TrashToken {
                id: id.into(),
                deleted_at: t2,
            })
            .collect();
        assert!(store
            .dispatch(Request::EmptyTrash {
                expected_ids: ids.into_iter().map(String::from).collect(),
                expected_tokens: Some(tokens),
            })
            .is_err());
    }
    // Fresh token t2 succeeds.
    let report = store
        .dispatch(Request::PurgeNote {
            id: note.id.clone(),
            expected_deleted_at: Some(t2),
        })
        .unwrap();
    assert_eq!(report["purged_notes"], 1);
    assert!(store.get(&note.id).is_err());
}

#[test]
fn import_conflict_uses_full_first_line_not_truncated_title() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    let prefix = "A".repeat(80);
    let first = format!("{prefix}-alpha\nbody 1");
    let second = format!("{prefix}-beta\nbody 2");
    let r1 = maintenance::import_files(
        store.conn_mut(),
        &[maintenance::ImportInput {
            filename: "a.md".into(),
            content: first.clone(),
        }],
        maintenance::ImportConflictPolicy::CreateNew,
    )
    .unwrap();
    assert_eq!(r1.imported_ids.len(), 1);

    // Must NOT collide with first note under OverwriteByTitle or SkipDuplicate.
    let r2 = maintenance::import_files(
        store.conn_mut(),
        &[maintenance::ImportInput {
            filename: "b.md".into(),
            content: second.clone(),
        }],
        maintenance::ImportConflictPolicy::OverwriteByTitle,
    )
    .unwrap();
    assert_eq!(r2.overwritten, 0);
    assert_eq!(r2.skipped, 0);
    assert_eq!(r2.imported_ids.len(), 1);
    assert_ne!(r2.imported_ids[0], r1.imported_ids[0]);
    assert_eq!(store.get(&r1.imported_ids[0]).unwrap().content, first);
    assert_eq!(store.get(&r2.imported_ids[0]).unwrap().content, second);

    // Exact full-first-line match STILL overwrites.
    let updated_first = format!("{prefix}-alpha\nbody 1 updated");
    let r3 = maintenance::import_files(
        store.conn_mut(),
        &[maintenance::ImportInput {
            filename: "a2.md".into(),
            content: updated_first.clone(),
        }],
        maintenance::ImportConflictPolicy::OverwriteByTitle,
    )
    .unwrap();
    assert_eq!(r3.overwritten, 1);
    assert_eq!(r3.imported_ids, vec![r1.imported_ids[0].clone()]);
    assert_eq!(
        store.get(&r1.imported_ids[0]).unwrap().content,
        updated_first
    );
}

#[test]
fn reader_search_handles_backlinks_open_tasks_global_title_sort_and_lightweight_bootstrap() {
    let dir = tempdir().unwrap();
    let db = Database::new(dir.path().join("notes.db"));
    let boot = futures_executor::block_on(db.request(Request::Bootstrap {
        include_notes: Some(false),
    }))
    .unwrap();
    assert_eq!(boot["notes"].as_array().unwrap().len(), 0);
    let oldest_id = boot["active"]["id"].as_str().unwrap().to_string();
    futures_executor::block_on(db.request(Request::SaveNote {
        id: oldest_id.clone(),
        content: "# AAA Target\nSee [[AAA Target]]\n- [ ] finish audit".into(),
        revision: 1,
        selection_start: 0,
        selection_end: 0,
        base_revision: None,
        writer_id: None,
    }))
    .unwrap();

    // Create 52 newer "ZZZ" notes (one with fenced code false positives).
    for i in 0..52 {
        let created = futures_executor::block_on(db.request(Request::CreateNote)).unwrap();
        let id = created["id"].as_str().unwrap().to_string();
        let body = if i == 0 {
            format!("# ZZZ {i}\n```\n[[AAA Target]]\n- [ ] code task\n```\n`[[AAA Target]]`\n\n    [[AAA Target]]\n    - [ ] indented task")
        } else {
            format!("# ZZZ {i}\nplain body")
        };
        futures_executor::block_on(db.request(Request::SaveNote {
            id,
            content: body,
            revision: 1,
            selection_start: 0,
            selection_end: 0,
            base_revision: None,
            writer_id: None,
        }))
        .unwrap();
    }

    // Global Title A-Z sort with limit 50 MUST include the older "AAA Target" note first!
    let sorted = futures_executor::block_on(db.request(Request::SearchNotes {
        query: String::new(),
        deleted: false,
        tag: None,
        starred_only: false,
        limit: Some(50),
        backlink_target: None,
        open_tasks_only: false,
        sort_by_title: true,
    }))
    .unwrap();
    let arr = sorted.as_array().unwrap();
    assert_eq!(arr.len(), 50);
    assert_eq!(arr[0]["id"], oldest_id);

    // Backlink search skips fenced/inline code and returns exact UTF-16 jump range.
    let bl = futures_executor::block_on(db.request(Request::SearchNotes {
        query: String::new(),
        deleted: false,
        tag: None,
        starred_only: false,
        limit: None,
        backlink_target: Some("# AAA Target".into()),
        open_tasks_only: false,
        sort_by_title: false,
    }))
    .unwrap();
    let bl_arr = bl.as_array().unwrap();
    assert_eq!(bl_arr.len(), 1);
    assert_eq!(bl_arr[0]["id"], oldest_id);
    assert!(
        bl_arr[0]["match_end_utf16"].as_u64().unwrap()
            > bl_arr[0]["match_start_utf16"].as_u64().unwrap()
    );

    // Open-task search skips fenced code and returns exact UTF-16 jump range.
    let tasks = futures_executor::block_on(db.request(Request::SearchNotes {
        query: String::new(),
        deleted: false,
        tag: None,
        starred_only: false,
        limit: None,
        backlink_target: None,
        open_tasks_only: true,
        sort_by_title: false,
    }))
    .unwrap();
    let t_arr = tasks.as_array().unwrap();
    assert_eq!(t_arr.len(), 1);
    assert_eq!(t_arr[0]["id"], oldest_id);
    assert!(
        t_arr[0]["match_end_utf16"].as_u64().unwrap()
            > t_arr[0]["match_start_utf16"].as_u64().unwrap()
    );

    // ListVersions routes through reader cleanly.
    let versions =
        futures_executor::block_on(db.request(Request::ListVersions { id: oldest_id })).unwrap();
    assert!(!versions.as_array().unwrap().is_empty());
}
