use futures_executor::block_on;
use notes_core::{search::search_history, Database, Request, Store};
use rusqlite::{
    trace::{TraceEvent, TraceEventCodes},
    Connection,
};
use std::{
    future::Future,
    sync::mpsc,
    task::{Context, Waker},
    time::{Duration, Instant},
};
use tempfile::tempdir;

#[test]
fn settings_reads_one_statement_and_selection_skips_ineligible_bodies() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    store.set_setting("locale", "en-US").unwrap();
    store.set_setting("font_size", "99").unwrap();
    let (send, statements) = mpsc::channel();
    store
        .conn_mut()
        .trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(move |event: TraceEvent<'_>| {
                if let TraceEvent::Stmt(_, sql) = event {
                    send.send(sql.to_owned()).unwrap();
                }
            }),
        )
        .unwrap();
    let settings = store.settings().unwrap();
    assert_eq!(
        (settings.locale.as_str(), settings.font_size),
        ("en-US", 28)
    );
    assert_eq!(settings.shortcut, "Ctrl+Alt+N");
    assert_eq!(statements.try_iter().count(), 1);

    // An ineligible body cannot even be decoded as UTF-8. Any needless UPDATE fails.
    store
        .conn()
        .execute_batch(
            "INSERT INTO notes(id,content,revision,updated_at) VALUES('n',x'ff',1,1);
        CREATE TRIGGER no_write BEFORE UPDATE OF selection_start ON notes
        BEGIN SELECT raise(ABORT,'unchanged selection wrote a row'); END;",
        )
        .unwrap();
    let select = |store: &mut Store, revision, offset| {
        store.dispatch(Request::SaveSelection {
            id: "n".into(),
            revision,
            selection_start: offset,
            selection_end: offset,
        })
    };
    select(&mut store, 0, 3).unwrap();
    select(&mut store, 1, 0).unwrap();
    store
        .conn()
        .execute_batch("UPDATE notes SET deleted_at=2")
        .unwrap();
    select(&mut store, 1, 3).unwrap();
    store
        .conn()
        .execute_batch("DROP TRIGGER no_write; UPDATE notes SET deleted_at=NULL,content='🌱x'")
        .unwrap();
    select(&mut store, 1, 99).unwrap();
    assert_eq!(store.get("n").unwrap().selection_start, 3);
    let changes = store.conn().total_changes();
    select(&mut store, 1, 99).unwrap();
    assert_eq!(store.conn().total_changes(), changes);
}

#[test]
fn history_opens_timelines_only_for_sql_candidates_and_verifies_folded_offsets() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let store = Store::open(&path).unwrap();
    store
        .conn()
        .execute_batch(
            "INSERT INTO notes(id,updated_at) VALUES('overlap',1),('nul',2),('miss',3);
         INSERT INTO versions(note_id,created_at,reason,content) VALUES
            ('overlap',1,'idle','Aaa'), ('nul',2,'idle','a'||char(0)||'K税'),
            ('miss',3,'idle','other');",
        )
        .unwrap();
    let mut reader = Store::open_readonly(&path).unwrap();
    let (send, timelines) = mpsc::channel();
    reader
        .trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(move |event: TraceEvent<'_>| {
                if let TraceEvent::Stmt(_, sql) = event {
                    if sql.contains("FROM versions WHERE note_id=?1 ORDER BY") {
                        send.send(()).unwrap();
                    }
                }
            }),
        )
        .unwrap();
    for (query, expected, start, candidates) in [
        ("aa", "overlap", 0, 2), // LIKE includes NUL bodies for verification.
        ("k", "nul", 2, 1),
        ("税", "nul", 3, 1),
        ("\0k", "nul", 1, 1),
    ] {
        let found = search_history(&reader, query, 10, None).unwrap();
        assert_eq!(found.hits.len(), 1, "{query:?}");
        assert_eq!(found.hits[0].note_id, expected);
        assert_eq!(found.hits[0].match_start_utf16, start);
        assert_eq!(timelines.try_iter().count(), candidates, "{query:?}");
    }
}

fn p95(mut run: impl FnMut()) -> Duration {
    run();
    let mut samples: Vec<_> = (0..40)
        .map(|_| {
            let start = Instant::now();
            run();
            start.elapsed()
        })
        .collect();
    samples.sort_unstable();
    samples[37]
}

#[test]
fn tray_top_five_on_ten_thousand_notes() {
    let dir = tempdir().unwrap();
    let db = Database::new(dir.path().join("notes.db"));
    block_on(db.call(|store| {
        store
            .conn()
            .execute_batch(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
         INSERT INTO notes(id,title,updated_at,starred,deleted_at)
         SELECT printf('%05d',i),'Title '||i,i/3,i%10=0,CASE WHEN i=10000 THEN i END FROM n",
            )
            .map_err(|e| e.to_string())
    }))
    .unwrap();
    let list = || {
        block_on(db.request(Request::ListNotes {
            query: String::new(),
            deleted: false,
        }))
        .unwrap()
    };
    let rows = list();
    let expected: Vec<_> = rows
        .as_array()
        .unwrap()
        .iter()
        .take(5)
        .map(|row| {
            (
                row["id"].as_str().unwrap().to_owned(),
                row["title"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(expected[0].0, "09990");
    assert!(block_on(db.recent_tray_notes(0)).unwrap().is_empty());
    let legacy = p95(|| {
        std::hint::black_box(list());
    });
    let tray = p95(|| assert_eq!(block_on(db.recent_tray_notes(5)).unwrap(), expected));
    eprintln!("10000 notes, warm reader, n=40, ListNotes P95 {legacy:?}, tray(5) P95 {tray:?}");
    assert!(tray < Duration::from_millis(5), "tray P95 {tray:?}");
}

fn checkpoint(conn: &Connection, sql: &str) -> (i64, i64) {
    conn.query_row(sql, [], |row| Ok((row.get(1)?, row.get(2)?)))
        .unwrap()
}

#[test]
fn idle_hint_checkpoints_available_wal_frames_with_a_pinned_reader() {
    let dir = tempdir().unwrap();
    let db = Database::new(dir.path().join("notes.db"));
    let write = |value| block_on(db.call(move |store| store.set_setting("marker", value))).unwrap();
    let idle = || {
        db.shrink_idle_memory();
        block_on(db.call(|_| Ok(()))).unwrap();
    };
    write("first");
    let monitor = Connection::open(db.path()).unwrap();
    let pinned = db.open_readonly().unwrap();
    pinned
        .execute_batch("BEGIN; SELECT * FROM settings")
        .unwrap();
    write("second");
    idle();
    let (log, copied) = checkpoint(&monitor, "PRAGMA wal_checkpoint(NOOP)");
    assert!(copied > 0 && copied < log);
    pinned.execute_batch("ROLLBACK").unwrap();
    idle();
    assert_eq!(
        checkpoint(&monitor, "PRAGMA wal_checkpoint(NOOP)"),
        (log, log)
    );
}

#[test]
fn interrupt_releases_a_live_history_snapshot_and_the_worker_accepts_its_successor() {
    let dir = tempdir().unwrap();
    let db = Database::new(dir.path().join("notes.db"));
    block_on(db.call(|store| {
        store
            .conn()
            .execute_batch(
                "INSERT INTO notes(id,updated_at,content) VALUES('one',1,'invoice');
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4096)
         INSERT INTO versions(note_id,content,created_at,reason)
         SELECT 'one', CASE WHEN i=1 THEN '发票' ELSE printf('%08192d',i) END, i, 'idle' FROM n",
            )
            .map_err(|e| e.to_string())
    }))
    .unwrap();
    let monitor = Connection::open(db.path()).unwrap();
    monitor
        .execute_batch("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;")
        .unwrap();
    checkpoint(&monitor, "PRAGMA wal_checkpoint(TRUNCATE)");
    let mut seq = 0;
    let mut interrupts = Vec::new();
    let mut checkpoints = Vec::new();
    for _ in 0..41 {
        let mut scan = Box::pin(db.request(Request::SearchHistory {
            query: "缺".into(),
            limit: Some(1),
        }));
        assert!(scan
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
        // A later commit cannot be fully checkpointed once the scan holds its read mark.
        let start = Instant::now();
        let mut pinned = false;
        loop {
            seq += 1;
            monitor
                .execute("INSERT OR REPLACE INTO settings VALUES('marker',?1)", [seq])
                .unwrap();
            let (log, copied) = checkpoint(&monitor, "PRAGMA wal_checkpoint(PASSIVE)");
            if copied < log {
                pinned = true;
                break;
            }
            if scan
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_ready()
            {
                break;
            }
            assert!(
                start.elapsed() < Duration::from_secs(2),
                "search never pinned a WAL snapshot"
            );
        }
        if !pinned {
            continue;
        }
        let cancelled_at = Instant::now();
        db.cancel_history_search();
        assert_eq!(block_on(scan).unwrap()["cancelled"], true);
        interrupts.push(cancelled_at.elapsed());
        let (log, copied) = checkpoint(&monitor, "PRAGMA wal_checkpoint(PASSIVE)");
        checkpoints.push(cancelled_at.elapsed());
        assert_eq!(log, copied, "cancelled search retained its snapshot");
    }
    assert!(
        interrupts.len() >= 10,
        "expected >=10 live snapshot interrupts, observed {}",
        interrupts.len()
    );
    for samples in [&mut interrupts, &mut checkpoints] {
        samples.remove(0); // Warm-up
        samples.sort_unstable();
    }
    let p95_idx = ((interrupts.len() * 95).saturating_sub(1)) / 100;
    let limit_ms =
        if std::env::var_os("JOTMORI_RELAX_PERF").as_deref() == Some(std::ffi::OsStr::new("1")) {
            25
        } else {
            5
        };
    eprintln!(
        "live history search, n={}, cancel to reply P95 {:?}, through checkpoint P95 {:?}",
        interrupts.len(),
        interrupts[p95_idx],
        checkpoints[p95_idx]
    );
    assert!(
        interrupts[p95_idx] < Duration::from_millis(limit_ms),
        "interrupt P95 {:?}",
        interrupts[p95_idx]
    );
    // Rapid replacement resolves both the running scan and any superseded pending requests.
    let mut superseded = Vec::new();
    for _ in 0..32 {
        let mut scan = Box::pin(db.request(Request::SearchHistory {
            query: "缺".into(),
            limit: Some(1),
        }));
        assert!(scan
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
        superseded.push(scan);
    }
    let next = block_on(db.request(Request::SearchHistory {
        query: "发票".into(),
        limit: Some(1),
    }))
    .unwrap();
    for scan in superseded {
        assert_eq!(block_on(scan).unwrap()["cancelled"], true);
    }
    assert_eq!(next["cancelled"], false);
    assert_eq!(next["hits"][0]["note_id"], "one");
}
