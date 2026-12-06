use notes_core::maintenance::*;
use notes_core::Store;
use rusqlite::{params, types::Value, Connection};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tempfile::{tempdir, TempDir};

fn database() -> (TempDir, PathBuf, Connection) {
    let dir = tempdir().unwrap();
    let path = dir.path().join("source.db");
    drop(Store::open(&path).unwrap());
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    (dir, path, conn)
}

fn input(filename: &str, content: &str) -> ImportInput {
    ImportInput {
        filename: filename.into(),
        content: content.into(),
    }
}

fn contents(conn: &Connection, sql: &str) -> Vec<Vec<Value>> {
    let mut statement = conn.prepare(sql).unwrap();
    let columns = statement.column_count();
    statement
        .query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn staging_exists(parent: &Path) -> bool {
    match parent.read_dir() {
        Ok(mut entries) => entries.any(|e| {
            e.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".jotmori-")
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => panic!("cannot inspect staging directory: {e}"),
    }
}

fn python(code: &str, path: &Path) -> String {
    let exe = if cfg!(windows) { "python" } else { "python3" };
    let result = Command::new(exe)
        .args(["-I", "-B", "-c", code])
        .arg(path)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

#[test]
fn hot_backup_under_continuous_writes_roundtrips_every_column() {
    let (dir, src, mut conn) = database();
    let stable = import_files(
        &mut conn,
        &[
            input("a.md", "中文 🐈\r\n第一行\r\n"),
            input("b.txt", "进回收站\n\n"),
            input("large.md", &"正文\n".repeat(450_000)),
        ],
        ImportConflictPolicy::CreateNew,
    )
    .unwrap()
    .imported_ids;
    conn.execute(
        "UPDATE notes SET starred=1,revision=19,selection_start=3,selection_end=6 WHERE id=?1",
        [&stable[0]],
    )
    .unwrap();
    conn.execute(
        "UPDATE notes SET deleted_at=17000,revision=4 WHERE id=?1",
        [&stable[1]],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO settings VALUES('active_id',?1),('custom','✓')",
        [&stable[0]],
    )
    .unwrap();
    let mut writer = Store::open(&src).unwrap();
    let changing = writer.create().unwrap().id;
    let backup = dir.path().join("sub/portable.db");
    let parent = backup.parent().unwrap();
    let (ready, receive) = mpsc::sync_channel(1);
    let done = AtomicBool::new(false);
    let overlap = AtomicUsize::new(0);
    let report = thread::scope(|s| {
        s.spawn(|| {
            let mut i = 1;
            while !done.load(Ordering::Acquire) {
                writer
                    .save(&changing, &format!("revision {i}"), i, 0, 0)
                    .unwrap();
                if i == 1 {
                    ready.send(()).unwrap();
                }
                if staging_exists(parent) {
                    overlap.fetch_add(1, Ordering::Relaxed);
                }
                i += 1;
                thread::sleep(Duration::from_millis(1));
            }
        });
        receive.recv_timeout(Duration::from_secs(10)).unwrap();
        let result = hot_backup(&src, &backup, 1, None);
        done.store(true, Ordering::Release);
        result.unwrap()
    });
    assert!(overlap.load(Ordering::Relaxed) > 0);
    assert_eq!(report.path, backup);
    assert_eq!(report.bytes, fs::metadata(&backup).unwrap().len());
    assert_eq!(
        report.sha256,
        python(
            "import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())",
            &backup
        )
    );
    assert_eq!(report.notes_count, 4);
    assert_eq!(report.quick_check, "ok");
    assert!(report.foreign_key_ok);
    assert_eq!(report.sqlite_version, rusqlite::version());
    assert!(!staging_exists(parent));
    for ext in ["db-wal", "db-shm", "db-journal"] {
        assert!(!backup.with_extension(ext).exists());
    }
    let copy = Store::open_readonly(&backup).unwrap();
    assert_eq!(
        copy.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
            .unwrap(),
        "delete"
    );
    let restored = restore_backup_to_dir(&backup, &dir.path().join("restored")).unwrap();
    assert_eq!(restored.schema_version, 2);
    assert_eq!(restored.notes_count, report.notes_count);
    assert_eq!(restored.versions_count, report.versions_count);
    let restored_conn = Store::open_readonly(&restored.db_path).unwrap();
    for query in [
        "SELECT * FROM notes ORDER BY id",
        "SELECT * FROM versions ORDER BY id",
        "SELECT * FROM settings ORDER BY key",
    ] {
        assert_eq!(contents(&copy, query), contents(&restored_conn, query));
    }
    let live = Store::open(&src).unwrap();
    let restored = Store::open(&restored.db_path).unwrap();
    for id in &stable {
        assert_eq!(live.get(id).unwrap(), restored.get(id).unwrap());
    }
    let concurrent = restored.get(&changing).unwrap();
    assert_eq!(
        concurrent.content,
        format!("revision {}", concurrent.revision)
    );
    assert!(concurrent.revision >= 1);
    verify_create_save_reopen(restored);
}

#[test]
fn cancellation_during_copy_keeps_prior_backup_and_removes_staging() {
    let (dir, src, conn) = database();
    conn.execute(
        "INSERT INTO notes(id,content,updated_at) VALUES('large',zeroblob(16777216),1)",
        [],
    )
    .unwrap();
    let dst = dir.path().join("backup.db");
    fs::write(&dst, b"previous file").unwrap();
    let parent = dst.parent().unwrap();
    let flag = AtomicBool::new(false);
    thread::scope(|s| {
        s.spawn(|| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !staging_exists(parent) {
                assert!(Instant::now() < deadline);
                thread::yield_now();
            }
            flag.store(true, Ordering::Release);
        });
        assert!(hot_backup(&src, &dst, 16, Some(&flag))
            .unwrap_err()
            .contains("cancelled"));
    });
    assert_eq!(fs::read(&dst).unwrap(), b"previous file");
    assert!(!staging_exists(parent));
}

#[test]
fn restore_migrates_v1_and_leaves_the_input_intact() {
    let dir = tempdir().unwrap();
    let src = dir.path().join("old.db");
    let conn = Connection::open(&src).unwrap();
    conn.execute_batch("PRAGMA user_version=1;
        CREATE TABLE notes(id TEXT PRIMARY KEY,content TEXT NOT NULL DEFAULT '',revision INTEGER NOT NULL DEFAULT 0,updated_at INTEGER,
            deleted_at INTEGER,selection_start INTEGER DEFAULT 0,selection_end INTEGER DEFAULT 0);
        CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id TEXT REFERENCES notes(id),content TEXT,created_at INTEGER,reason TEXT);
        CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO notes VALUES('id','中文' || char(10) || 'preview',7,19,NULL,1,3);
        INSERT INTO versions VALUES(8,'id','early',17,'create');
        INSERT INTO settings VALUES('mode','v1');").unwrap();
    drop(conn);
    let original = fs::read(&src).unwrap();
    let target = dir.path().join("restored");
    let restored = restore_backup_to_dir(&src, &target).unwrap();
    assert_eq!(
        (
            restored.schema_version,
            restored.notes_count,
            restored.versions_count
        ),
        (2, 1, 1)
    );
    let store = Store::open(&restored.db_path).unwrap();
    let note = store.get("id").unwrap();
    assert_eq!(
        (note.revision, note.selection_start, note.selection_end),
        (7, 1, 3)
    );
    assert_eq!(store.list("", false).unwrap()[0].preview, "preview");
    assert_eq!(store.version("id", 8).unwrap().content, "early");
    assert_eq!(store.setting("mode").unwrap().as_deref(), Some("v1"));
    verify_create_save_reopen(store);
    assert_eq!(fs::read(&src).unwrap(), original);
    assert!(restore_backup_to_dir(&src, &target).is_err());
}

#[test]
fn restore_rejects_fk_damage_unknown_schema_missing_table_and_non_database() {
    let (dir, src, conn) = database();
    let target = dir.path().join("restored");
    conn.execute_batch(
        "PRAGMA foreign_keys=OFF; INSERT INTO versions VALUES(1,'orphan','bad',3,'create')",
    )
    .unwrap();
    assert!(!integrity_check(&conn, &src).unwrap().foreign_key_ok);
    assert!(restore_backup_to_dir(&src, &target)
        .unwrap_err()
        .contains("foreign_key_ok=false"));
    conn.execute_batch("DELETE FROM versions; PRAGMA user_version=3")
        .unwrap();
    assert!(restore_backup_to_dir(&src, &target).is_err());
    conn.execute_batch("PRAGMA user_version=2; DROP TABLE settings")
        .unwrap();
    assert!(restore_backup_to_dir(&src, &target).is_err());
    drop(conn);
    fs::write(&src, b"invalid SQLite file").unwrap();
    assert!(restore_backup_to_dir(&src, &target).is_err());
    assert_eq!(target.read_dir().unwrap().count(), 0);
}

#[test]
fn exports_preserve_utf8_and_zip_headers_manifest_and_collision_safe_names() {
    let (dir, _, conn) = database();
    for (id, title, content, trash) in [
        ("12345678-a", "中文:笔记", "中文:笔记\r\n🐈\r\n\0", None),
        ("12345678-b", "中文:笔记", "second\n", None),
        ("rare", "CON.test", "deleted", Some(23)),
    ] {
        conn.execute("INSERT INTO notes(id,title,content,updated_at,revision,starred,deleted_at) VALUES(?1,?2,?3,71,8,1,?4)",
            params![id,title,content,trash]).unwrap();
        conn.execute(
            "INSERT INTO versions(note_id,content,created_at,reason) VALUES(?1,?2,2,'import')",
            params![id, content],
        )
        .unwrap();
    }
    let md = export_note_markdown(&conn, "12345678-a", &dir.path().join("out/one.md")).unwrap();
    assert_eq!(
        fs::read(&md.path).unwrap(),
        "中文:笔记\r\n🐈\r\n\0".as_bytes()
    );
    assert!(export_note_markdown(&conn, "missing", &md.path).is_err());
    assert_eq!(md.bytes, fs::metadata(&md.path).unwrap().len());
    assert_eq!(md.notes_count, 1);
    let zip = dir.path().join("out/all.zip");
    for deleted in [false, true] {
        let report = export_all_zip(&conn, &zip, deleted).unwrap();
        let n = if deleted { 3 } else { 2 };
        assert_eq!(report.notes_count, n);
        let count = python(
            r#"
import json,struct,sys,zipfile,zlib
from pathlib import Path
p=Path(sys.argv[1]); data=p.read_bytes()
with zipfile.ZipFile(p) as z:
    assert z.testzip() is None
    assert len(set(z.namelist())) == len(z.namelist())
    notes=json.loads(z.read('manifest.json'))['notes']
    assert len(z.namelist())==len(notes)+1
    for info in z.infolist():
        assert info.flag_bits==2048 and info.compress_type==zipfile.ZIP_STORED
        sig,ver,flags,method,t,d,crc,cs,us,nl,xl=struct.unpack_from('<I5H3I2H',data,info.header_offset)
        assert sig==0x04034b50 and flags==2048 and method==0 and crc==info.CRC
        start=info.header_offset+30
        assert data[start:start+nl].decode('utf8')==info.filename
        assert zlib.crc32(z.read(info))==crc and cs==us==info.file_size
    for note in notes:
        file=note['filename']; id=note['id']
        assert note['revision']==8 and note['updated_at']==71 and note['starred'] and note['versions_count']==1
        if id=='rare':
            assert note['deleted_at']==23 and file.startswith('trash/_CON.test-')
            assert z.read(file)==b'deleted'
        else:
            assert note['deleted_at'] is None and note['title']=='中文:笔记'
            assert file.startswith('中文_笔记-12345678') and file.endswith('.md')
            assert z.read(file).decode()==('中文:笔记\r\n🐈\r\n\0' if id.endswith('a') else 'second\n')
    print(len(notes))
"#,
            &zip,
        );
        assert_eq!(count, n.to_string());
    }
}

#[test]
fn imports_are_atomic_and_obey_all_three_live_note_conflict_policies() {
    let (_dir, _, mut conn) = database();
    let long = "字".repeat(130);
    let initial = import_files(
        &mut conn,
        &[
            input("一.MD", "标题\r\n之前"),
            input("二.txt", "标题\n另一本"),
            input("三.txt", &format!("{long}\n{long}")),
        ],
        ImportConflictPolicy::CreateNew,
    )
    .unwrap();
    assert_eq!(initial.imported_ids.len(), 3);
    assert_ne!(initial.imported_ids[0], initial.imported_ids[1]);
    let summary: (i64, i64) = conn
        .query_row(
            "SELECT length(title), length(preview) FROM notes WHERE id=?1",
            [&initial.imported_ids[2]],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(summary, (80, 100));
    conn.execute(
        "UPDATE notes SET deleted_at=1 WHERE id=?1",
        [&initial.imported_ids[1]],
    )
    .unwrap();
    let skip = import_files(
        &mut conn,
        &[
            input("same.md", "标题\r\n之前"),
            input("title.txt", "标题\nother"),
            input("new.txt", "new"),
            input("dupe.txt", "new"),
        ],
        ImportConflictPolicy::SkipDuplicate,
    )
    .unwrap();
    assert_eq!((skip.imported_ids.len(), skip.skipped), (1, 3));
    let over = import_files(
        &mut conn,
        &[input("name.md", "标题\n新文本")],
        ImportConflictPolicy::OverwriteByTitle,
    )
    .unwrap();
    assert_eq!(over.overwritten, 1);
    assert_eq!(over.imported_ids, [initial.imported_ids[0].clone()]);
    let mut stmt = conn
        .prepare("SELECT content,reason FROM versions WHERE note_id=?1 ORDER BY id")
        .unwrap();
    let snaps: Vec<(String, String)> = stmt
        .query_map([&over.imported_ids[0]], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        snaps,
        [
            ("标题\r\n之前".into(), "import".into()),
            ("标题\r\n之前".into(), "before_import".into()),
            ("标题\n新文本".into(), "import".into())
        ]
    );
    drop(stmt);
    conn.execute("UPDATE notes SET deleted_at=2 WHERE title='new'", [])
        .unwrap();
    let revived = import_files(
        &mut conn,
        &[input("x.txt", "new")],
        ImportConflictPolicy::SkipDuplicate,
    )
    .unwrap();
    assert_eq!(revived.skipped, 0);
    let before = contents(&conn, "SELECT * FROM notes ORDER BY id");
    let versions = contents(&conn, "SELECT * FROM versions ORDER BY id");
    assert!(import_files(
        &mut conn,
        &[input("x.md", "标题\nrollback"), input("bad.png", "bad")],
        ImportConflictPolicy::OverwriteByTitle
    )
    .is_err());
    assert_eq!(contents(&conn, "SELECT * FROM notes ORDER BY id"), before);
    assert_eq!(
        contents(&conn, "SELECT * FROM versions ORDER BY id"),
        versions
    );
}

#[test]
fn restore_as_new_copies_immutable_version_and_preserves_original() {
    let (_dir, path, mut conn) = database();
    let id = import_files(
        &mut conn,
        &[input("a.md", "☀\r\n\n正文")],
        ImportConflictPolicy::CreateNew,
    )
    .unwrap()
    .imported_ids
    .remove(0);
    let version: i64 = conn
        .query_row("SELECT id FROM versions", [], |r| r.get(0))
        .unwrap();
    conn.execute(
        "UPDATE notes SET content='later',revision=2,deleted_at=11 WHERE id=?1",
        [&id],
    )
    .unwrap();
    assert!(restore_version_as_new_note(&mut conn, "wrong owner", version).is_err());
    let restored = restore_version_as_new_note(&mut conn, &id, version).unwrap();
    assert_ne!(restored.id, id);
    assert_eq!(restored.content, "☀\r\n\n正文");
    let store = Store::open(&path).unwrap();
    assert_eq!(restored, store.get(&restored.id).unwrap());
    assert_eq!(store.get(&id).unwrap().content, "later");
    assert_eq!(store.list("", false).unwrap()[0].title, "☀");
    let reason: String = conn
        .query_row(
            "SELECT reason FROM versions WHERE note_id=?1",
            [&restored.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(reason, "restore_as_new");
}

#[test]
fn purge_checks_exact_confirmation_and_preserves_live_notes_and_history() {
    let (_dir, _, mut conn) = database();
    let ids = import_files(
        &mut conn,
        &[
            input("1.md", "a"),
            input("2.md", "b"),
            input("3.md", "c"),
            input("4.md", "d"),
        ],
        ImportConflictPolicy::CreateNew,
    )
    .unwrap()
    .imported_ids;
    conn.execute("UPDATE notes SET deleted_at=1 WHERE content!='d'", [])
        .unwrap();
    let original = contents(&conn, "SELECT * FROM versions ORDER BY id");
    assert!(empty_trash(&mut conn, &ids[..2]).is_err());
    assert!(purge_trashed_note(&mut conn, &ids[3]).is_err());
    assert!(purge_trashed_note(&mut conn, "missing").is_err());
    assert_eq!(
        contents(&conn, "SELECT * FROM versions ORDER BY id"),
        original
    );
    let one = purge_trashed_note(&mut conn, &ids[0]).unwrap();
    assert_eq!((one.purged_notes, one.purged_versions), (1, 1));
    conn.execute_batch("CREATE TRIGGER fail BEFORE DELETE ON notes WHEN OLD.content='c' BEGIN SELECT RAISE(ABORT,'failed'); END;").unwrap();
    assert!(empty_trash(&mut conn, &ids[1..3]).is_err());
    assert_eq!(contents(&conn, "SELECT * FROM versions").len(), 3);
    conn.execute_batch("DROP TRIGGER fail").unwrap();
    let rest = empty_trash(&mut conn, &[ids[2].clone(), ids[1].clone(), ids[2].clone()]).unwrap();
    assert_eq!((rest.purged_notes, rest.purged_versions), (2, 2));
    assert_eq!(contents(&conn, "SELECT * FROM versions").len(), 1);
    assert_eq!(contents(&conn, "SELECT * FROM notes").len(), 1);
    assert_eq!(empty_trash(&mut conn, &[]).unwrap().purged_notes, 0);
}

#[test]
fn integrity_and_disk_guard_precede_checkpoint_and_vacuum_reclaims_space() {
    let (_dir, path, mut conn) = database();
    conn.execute_batch(
        "PRAGMA wal_autocheckpoint=0;
        INSERT INTO notes(id,content,updated_at) VALUES('x',zeroblob(1048576),99);
        DELETE FROM notes; INSERT INTO notes(id,updated_at,deleted_at) VALUES('y',77,88);",
    )
    .unwrap();
    let prior = integrity_check(&conn, &path).unwrap();
    assert_eq!(prior.quick_check, "ok");
    assert!(prior.foreign_key_ok);
    assert_eq!(
        (
            prior.notes_count,
            prior.trashed_count,
            prior.versions_count,
            prior.schema_version
        ),
        (1, 1, 0, 2)
    );
    assert_eq!(prior.sqlite_version, rusqlite::version());
    assert!(prior.wal_bytes > 0);
    assert_eq!(prior.db_bytes, fs::metadata(&path).unwrap().len());
    assert!(vacuum_database(&mut conn, &path, Some(1))
        .unwrap_err()
        .contains("磁盘空间不足"));
    assert_eq!(
        integrity_check(&conn, &path).unwrap().wal_bytes,
        prior.wal_bytes
    );
    let result = vacuum_database(&mut conn, &path, None).unwrap();
    assert_eq!(result.before_bytes, prior.db_bytes + prior.wal_bytes);
    assert_eq!(result.after_bytes, fs::metadata(&path).unwrap().len());
    assert_eq!(result.freed_bytes, result.before_bytes - result.after_bytes);
    assert!(result.freed_bytes > 0);
    assert_eq!(integrity_check(&conn, &path).unwrap().quick_check, "ok");
}

fn verify_create_save_reopen(mut store: Store) {
    let path = store.path().to_owned();
    let note = store.create().unwrap();
    store.save(&note.id, "after restore", 1, 0, 0).unwrap();
    drop(store);
    assert_eq!(
        Store::open(&path).unwrap().get(&note.id).unwrap().content,
        "after restore"
    );
}

#[test]
fn restore_rejects_readable_but_unwritable_schema_before_publication() {
    for damage in [
        "ALTER TABLE settings RENAME TO old; CREATE TABLE settings AS SELECT * FROM old; DROP TABLE old",
        "ALTER TABLE versions RENAME TO old; CREATE TABLE versions(id INTEGER PRIMARY KEY, note_id TEXT REFERENCES notes(id), content TEXT, created_at INTEGER, reason TEXT); DROP TABLE old",
        "ALTER TABLE versions RENAME TO old; CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT, content TEXT, created_at INTEGER, reason TEXT); DROP TABLE old",
        "CREATE TRIGGER block_note_updates BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT, 'read-only notes'); END",
    ] {
        let (dir, src, conn) = database();
        conn.execute_batch(damage).unwrap();
        conn.execute_batch("PRAGMA journal_mode=DELETE").unwrap();
        drop(conn);
        let source_bytes = fs::read(&src).unwrap();
        let target = dir.path().join("restored");
        assert!(restore_backup_to_dir(&src, &target).is_err(), "{damage}");
        assert_eq!(target.read_dir().unwrap().count(), 0);
        assert_eq!(fs::read(&src).unwrap(), source_bytes);
    }
}
