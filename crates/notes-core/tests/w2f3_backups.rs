use notes_core::{
    maintenance::{hot_backup, list_backups, restore_backup_to_dir, run_rolling_backup},
    Store,
};
use std::{fs, sync::Barrier, thread};
use tempfile::tempdir;

#[test]
fn idle_runs_skip_publication_and_wal_changes_reach_the_restored_copy() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("notes.db");
    let backups = dir.path().join("backups");
    let store = Store::open(&db).unwrap();
    let run = || run_rolling_backup(&db, &backups, 7, 4).unwrap();
    assert!(list_backups(dir.path()).unwrap().is_empty());
    let first = run().unwrap();
    assert!(first.path.starts_with(backups.join("auto")));
    let original_time = first.path.metadata().unwrap().modified().unwrap();
    assert!(run().is_none());
    assert_eq!(
        original_time,
        first.path.metadata().unwrap().modified().unwrap()
    );

    for sql in [
        "INSERT INTO notes(id,updated_at) VALUES('note',123)",
        "UPDATE notes SET content='new',revision=revision+1",
        "UPDATE notes SET starred=1",
        "INSERT INTO versions(note_id,content,created_at,reason) VALUES('note','new',123,'history')",
        "INSERT INTO settings VALUES('theme','dark')",
    ] {
        store.conn().execute_batch(sql).unwrap();
        assert!(run().is_some(), "{sql}");
        assert!(run().is_none());
    }
    let entries = list_backups(dir.path()).unwrap();
    assert_eq!(entries.len(), 1);
    let restored = restore_backup_to_dir(
        &dir.path().join(&entries[0].relative_path),
        &dir.path().join("restored"),
    )
    .unwrap();
    assert_eq!((restored.notes_count, restored.versions_count), (1, 1));
    let digest = std::process::Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args([
            "-c",
            "import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())",
        ])
        .arg(&restored.db_path)
        .output()
        .unwrap();
    assert!(digest.status.success());
    assert_eq!(
        String::from_utf8(digest.stdout).unwrap().trim(),
        restored.sha256
    );
    let restored = Store::open(&restored.db_path).unwrap();
    assert_eq!(restored.settings().unwrap().theme, "dark");
    assert_eq!(restored.get("note").unwrap().content, "new");
}

#[test]
fn rotation_keeps_daily_and_weekly_copies_and_leaves_other_files_alone() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("notes.db");
    let backups = dir.path().join("backups");
    let store = Store::open(&db).unwrap();
    let first = run_rolling_backup(&db, &backups, 7, 4).unwrap().unwrap();
    let auto = backups.join("auto");
    let day = |name: &str| -> u64 {
        name.strip_prefix("daily-")
            .unwrap()
            .strip_suffix(".db")
            .unwrap()
            .parse()
            .unwrap()
    };
    let today = day(first.path.file_name().unwrap().to_str().unwrap());
    for age in 1..60 {
        fs::copy(&first.path, auto.join(format!("daily-{}.db", today - age))).unwrap();
    }

    let manual = backups.join("nested/manual.db");
    let rollback = dir.path().join("notes.db.v1.bak");
    // A legacy manual copy can even have the exact name pattern used by rotation.
    let legacy = auto.join("daily-1.db");
    let report = hot_backup(&db, &manual, 128, None).unwrap();
    let original = fs::read(&manual).unwrap();
    for path in [&rollback, &legacy] {
        fs::copy(&manual, path).unwrap();
    }
    store
        .conn()
        .execute_batch("INSERT INTO settings VALUES('theme','dark')")
        .unwrap();
    run_rolling_backup(&db, &backups, 7, 4).unwrap();
    let inventory = list_backups(dir.path()).unwrap();
    let mut days: Vec<_> = inventory
        .iter()
        .filter(|e| e.kind == "auto")
        .map(|e| day(&e.name))
        .collect();
    days.sort_unstable_by(|a, b| b.cmp(a));
    assert_eq!(&days[..7], &(0..7).map(|n| today - n).collect::<Vec<_>>());
    let expected_weeks: std::collections::HashSet<_> =
        (0..4).map(|n| (today - 7 + 3) / 7 - n).collect();
    let weeks = days[7..].iter().map(|d| (d + 3) / 7).collect();
    assert_eq!(expected_weeks, weeks);
    assert_eq!(days.len(), 11);
    assert!(inventory
        .iter()
        .any(|e| e.kind == "manual" && e.name == "manual.db" && e.bytes == report.bytes));
    assert!(inventory.iter().any(|e| e.kind == "v1_rollback"));
    for path in [&manual, &rollback, &legacy] {
        assert_eq!(fs::read(path).unwrap(), original);
    }
}

#[test]
fn overlapping_runs_publish_once_and_a_failed_refresh_preserves_the_previous_copy() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("notes.db");
    let backups = dir.path().join("backups");
    let store = Store::open(&db).unwrap();
    let run = || run_rolling_backup(&db, &backups, 7, 4);
    let barrier = Barrier::new(2);
    let copies = thread::scope(|scope| {
        let start = || {
            barrier.wait();
            run().unwrap()
        };
        let one = scope.spawn(start);
        let two = start();
        [one.join().unwrap(), two]
    });
    let mut reports = copies.into_iter().flatten();
    let report = reports.next().unwrap();
    assert!(reports.next().is_none());

    let original = fs::read(&report.path).unwrap();
    let journal = report.path.with_extension("db-journal");
    fs::write(&journal, b"occupied").unwrap();
    store
        .conn()
        .execute_batch("INSERT INTO settings VALUES('theme','dark')")
        .unwrap();
    assert!(run().is_err());
    assert_eq!(fs::read(&report.path).unwrap(), original);
    fs::remove_file(&journal).unwrap();
    assert!(run().unwrap().is_some());
    assert!(run().unwrap().is_none());

    // A manual DB occupying today's slot must survive too.
    fs::remove_file(&report.path).unwrap();
    hot_backup(&db, &report.path, 128, None).unwrap();
    let manual = fs::read(&report.path).unwrap();
    assert!(run().is_err());
    assert_eq!(fs::read(&report.path).unwrap(), manual);
}

#[cfg(unix)]
#[test]
fn inventory_and_rotation_do_not_follow_links() {
    use std::os::unix::fs::symlink;
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let db = dir.path().join("notes.db");
    let backups = dir.path().join("backups");
    let _store = Store::open(&db).unwrap();
    let run = || run_rolling_backup(&db, &backups, 7, 4);
    let external = outside.path().join("daily-1.db");
    fs::write(&external, b"keep").unwrap();
    symlink(outside.path(), &backups).unwrap();
    assert!(run().is_err());
    fs::remove_file(&backups).unwrap();
    fs::create_dir(&backups).unwrap();
    symlink(outside.path(), backups.join("auto")).unwrap();
    assert!(run().is_err());
    symlink(&external, dir.path().join("notes.db.v1.bak")).unwrap();
    symlink(&external, backups.join("manual.db")).unwrap();
    assert!(list_backups(dir.path()).unwrap().is_empty());
    assert!(run_rolling_backup(&db, outside.path(), 7, 4).is_err());
    assert_eq!(fs::read(&external).unwrap(), b"keep");
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
}

#[test]
fn rotation_survives_forward_jump_and_two_days_after_correction() {
    use notes_core::maintenance::run_rolling_backup_at;
    let dir = tempdir().unwrap();
    let db = dir.path().join("notes.db");
    let backups = dir.path().join("backups");
    let mut store = Store::open(&db).unwrap();
    let id = store.create().unwrap().id;
    let mut revision = 0;
    let mut publish = |day: u64| {
        revision += 1;
        store.save(&id, &day.to_string(), revision, 0, 0).unwrap();
        run_rolling_backup_at(&db, &backups, 7, 4, day)
            .unwrap()
            .unwrap()
            .path
    };
    let path = |day| backups.join("auto").join(format!("daily-{day}.db"));
    for day in 100..=150 {
        assert_eq!(publish(day), path(day));
    }
    assert_eq!(list_backups(dir.path()).unwrap().len(), 11);
    assert!(!path(100).exists());
    let future = publish(240);
    for day in [148, 149, 150, 240] {
        assert!(path(day).exists());
    }
    let future_bytes = fs::read(&future).unwrap();
    for day in [151, 152] {
        assert_eq!(publish(day), path(day));
    }
    assert_eq!(fs::read(&future).unwrap(), future_bytes);
    for day in [148, 149, 150, 151, 152, 240] {
        let conn = Store::open_readonly(&path(day)).unwrap();
        assert_eq!(
            conn.query_row("SELECT content FROM notes WHERE id=?1", [&id], |r| r
                .get::<_, String>(0))
                .unwrap(),
            day.to_string()
        );
    }
}
