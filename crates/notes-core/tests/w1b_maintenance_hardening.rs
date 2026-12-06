use notes_core::{maintenance::*, Store};
use rusqlite::{
    trace::{TraceEvent, TraceEventCodes},
    Connection,
};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tempfile::{tempdir, TempDir};

fn database() -> (TempDir, PathBuf, Connection) {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    drop(Store::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    (dir, path, db)
}

fn input(body: &str) -> ImportInput {
    ImportInput {
        filename: "same.md".into(),
        content: body.into(),
    }
}

fn create(db: &mut Connection, body: &str) -> String {
    import_files(db, &[input(body)], ImportConflictPolicy::CreateNew)
        .unwrap()
        .imported_ids
        .remove(0)
}

#[test]
fn blank_first_lines_match_only_identical_content_and_literal_titles_still_match() {
    for policy in [
        ImportConflictPolicy::SkipDuplicate,
        ImportConflictPolicy::OverwriteByTitle,
    ] {
        let (_dir, path, mut db) = database();
        let first = create(&mut db, "\nfirst");
        let literal = create(&mut db, "未命名\nliteral");
        let files = [
            input(" \r\nsecond"),
            input("\nthird"),
            input("\nthird"),
            input("未命名\nchanged"),
        ];
        let batch = import_files(&mut db, &files, policy).unwrap();
        let overwrite = matches!(policy, ImportConflictPolicy::OverwriteByTitle);
        assert_eq!(batch.imported_ids.len(), 2 + usize::from(overwrite));
        assert_eq!(batch.skipped, if overwrite { 1 } else { 2 });
        assert_eq!(batch.overwritten, usize::from(overwrite));
        if overwrite {
            assert_eq!(batch.imported_ids[2], literal);
        }
        let store = Store::open(&path).unwrap();
        assert_eq!(store.get(&first).unwrap().content, "\nfirst");
        for (id, file) in batch.imported_ids.iter().zip(&files).take(2) {
            assert_eq!(store.get(id).unwrap().content, file.content);
        }
    }
}

#[test]
fn identical_overwrite_preserves_revision_timestamp_and_history() {
    let (_dir, _, mut db) = database();
    create(&mut db, "a\r\nbody");
    db.execute("UPDATE notes SET updated_at=11,revision=9", [])
        .unwrap();
    let report = import_files(
        &mut db,
        &[input("a\r\nbody")],
        ImportConflictPolicy::OverwriteByTitle,
    )
    .unwrap();
    assert!(report.imported_ids.is_empty());
    assert_eq!((report.overwritten, report.skipped), (0, 1));
    let state: (i64, i64, i64) = db
        .query_row(
            "SELECT revision,updated_at,(SELECT count(*) FROM versions) FROM notes",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(state, (9, 11, 1));
}

#[test]
fn vacuum_checks_wal_budget_and_rejects_pinned_snapshot_before_compaction() {
    let (_dir, path, mut db) = database();
    db.busy_timeout(Duration::ZERO).unwrap();
    db.execute_batch(
        "PRAGMA wal_autocheckpoint=0; INSERT INTO notes(id,updated_at) VALUES('x',1);",
    )
    .unwrap();
    let reader = Store::open_readonly(&path).unwrap();
    reader.execute_batch("BEGIN; SELECT * FROM notes").unwrap();
    db.execute_batch("UPDATE notes SET content=zeroblob(1048576)")
        .unwrap();
    let before = integrity_check(&db, &path).unwrap();
    let old_budget = before.db_bytes * 22 / 10 + 4 * 1024 * 1024;
    assert!(vacuum_database(&mut db, &path, Some(old_budget))
        .unwrap_err()
        .contains("磁盘空间不足"));
    assert!(vacuum_database(&mut db, &path, Some(u64::MAX))
        .unwrap_err()
        .contains("WAL"));
    reader.execute_batch("ROLLBACK").unwrap();
    vacuum_database(&mut db, &path, Some(u64::MAX)).unwrap();
}

#[test]
fn completed_vacuum_reports_remaining_wal_when_a_new_reader_pins_it() {
    let (_dir, path, mut db) = database();
    db.busy_timeout(Duration::ZERO).unwrap();
    db.execute_batch(
        "PRAGMA wal_autocheckpoint=0; INSERT INTO notes(id,updated_at) VALUES('x',1);",
    )
    .unwrap();
    let reader = Store::open_readonly(&path).unwrap();
    let passive = Arc::new(AtomicBool::new(false));
    let observed = passive.clone();
    let mut vacuum_started = false;
    db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, sql) = event {
                match sql {
                    "VACUUM" => vacuum_started = true,
                    "PRAGMA wal_checkpoint(TRUNCATE)" if vacuum_started => {
                        reader.execute_batch("BEGIN; SELECT * FROM notes").unwrap();
                    }
                    "PRAGMA wal_checkpoint(PASSIVE)" => observed.store(true, Ordering::Relaxed),
                    _ => (),
                }
            }
        }),
    )
    .unwrap();
    let report = vacuum_database(&mut db, &path, Some(u64::MAX)).unwrap();
    let actual = integrity_check(&db, &path).unwrap();
    assert!(passive.load(Ordering::Relaxed));
    assert!(actual.wal_bytes > 0);
    assert_eq!(report.after_bytes, actual.db_bytes + actual.wal_bytes);
}

#[test]
fn restore_rolls_back_note_and_snapshot_when_activation_fails() {
    let (_dir, path, mut db) = database();
    let id = create(&mut db, "source");
    db.execute_batch(
        "INSERT INTO settings VALUES('active_id','original');
         CREATE TRIGGER fail BEFORE UPDATE ON settings WHEN NEW.key='active_id'
         BEGIN SELECT RAISE(ABORT,'activation'); END;",
    )
    .unwrap();
    assert!(restore_version_as_new_note(&mut db, &id, 1)
        .unwrap_err()
        .contains("activation"));
    for table in ["notes", "versions"] {
        let count: i64 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
    let store = Store::open(&path).unwrap();
    assert_eq!(
        store.setting("active_id").unwrap().as_deref(),
        Some("original")
    );
    db.execute_batch("DROP TRIGGER fail").unwrap();
    let restored = restore_version_as_new_note(&mut db, &id, 1).unwrap();
    assert_eq!(store.setting("active_id").unwrap(), Some(restored.id));
}

#[test]
fn old_staging_files_survive_successful_backup_restore_and_export() {
    let (dir, path, mut db) = database();
    let id = create(&mut db, "abc");
    let restore = dir.path().join("restore");
    let backup = dir.path().join("copy.db");
    fs::create_dir(&restore).unwrap();
    let leftovers = [
        dir.path().join("copy.db.tmp"),
        dir.path().join("out.md.tmp"),
        restore.join("notes.db.restore.tmp.v1.bak"),
        restore.join("notes.db.restore.tmp-wal"),
    ];
    for p in &leftovers {
        fs::write(p, b"older attempt").unwrap();
    }
    hot_backup(&path, &backup, 16, None).unwrap();
    export_note_markdown(&db, &id, &dir.path().join("out.md")).unwrap();
    let restored = restore_backup_to_dir(&backup, &restore).unwrap();
    let store = Store::open(&restored.db_path).unwrap();
    assert_eq!(store.get(&id).unwrap().content, "abc");
    for p in &leftovers {
        assert_eq!(fs::read(p).unwrap(), b"older attempt");
    }
}

#[test]
fn missing_note_is_reported_before_destination_creation() {
    let (dir, _, db) = database();
    let dest = dir.path().join("new/out.md");
    assert!(export_note_markdown(&db, "missing", &dest)
        .unwrap_err()
        .contains("便签不存在"));
    assert!(!dest.parent().unwrap().exists());
}

#[test]
fn future_journal_path_cannot_be_created_as_a_directory() {
    let (_dir, path, _db) = database();
    let journal = path.with_file_name("notes.db-journal");
    assert!(hot_backup(&path, &journal.join("copy.db"), 16, None).is_err());
    assert!(!journal.exists());
}

#[test]
fn duplicate_checks_share_one_live_note_lookup_across_the_batch() {
    use std::sync::atomic::AtomicUsize;

    let (_dir, _, mut db) = database();
    create(&mut db, "seed");
    let selects = Arc::new(AtomicUsize::new(0));
    let observed = selects.clone();
    db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, sql) = event {
                let sql = sql.to_ascii_uppercase();
                if sql.starts_with("SELECT") && sql.contains("FROM NOTES") {
                    observed.fetch_add(1, Ordering::Relaxed);
                }
            }
        }),
    )
    .unwrap();
    let files: Vec<_> = (0..50).map(|i| input(&format!("seed\n{i}"))).collect();
    let report = import_files(&mut db, &files, ImportConflictPolicy::SkipDuplicate).unwrap();
    assert_eq!(report.skipped, files.len());
    assert_eq!(selects.load(Ordering::Relaxed), 1);
}
