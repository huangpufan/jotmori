use futures_executor::block_on;
use notes_core::{compute_title_and_preview, Database, Request, Store};
use rusqlite::{
    backup::{Backup, StepResult},
    params, Connection,
};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use tempfile::tempdir;

// Keep one trial's fsyncs and recovery work out of the next trial's timings
// when cargo test uses its default parallel test runner.
static TRIAL: Mutex<()> = Mutex::new(());
fn isolated_trial() -> MutexGuard<'static, ()> {
    TRIAL.lock().unwrap_or_else(|err| err.into_inner())
}

fn percentile(sorted: &[Duration], pct: usize) -> Duration {
    sorted[(sorted.len() * pct).div_ceil(100) - 1]
}

fn integrity(conn: &Connection) {
    let check: String = conn
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    assert!(!conn
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap());
}

fn list(db: &Database, query: &str) -> serde_json::Value {
    block_on(db.request(Request::ListNotes {
        query: query.into(),
        deleted: false,
    }))
    .unwrap()
}

#[test]
fn ten_thousand_notes_search_p95_under_50ms() {
    let _trial = isolated_trial();
    let dir = tempdir().unwrap();
    let path = dir.path().join("search.db");
    drop(Store::open(&path).unwrap());
    let queries = ["税", "发票", "Ledger", "q7z-unique", ""];
    let mut matches = vec![Vec::new(); queries.len()];
    {
        let mut conn = Connection::open(&path).unwrap();
        let tx = conn.transaction().unwrap();
        let mut insert = tx
            .prepare(
                "INSERT INTO notes(id,content,title,preview,updated_at,revision)
            VALUES (?1,?2,?3,?4,?5,1)",
            )
            .unwrap();
        for i in 0..10_000 {
            let title = format!("# 周报 {i}");
            let tag = match i % 97 {
                0 => "#税务",
                1 | 2 => "#发票",
                3 => "#ledger",
                _ if i == 9999 => "#q7z-unique",
                _ => "#会议",
            };
            let line = "- [ ] Review the draft with the team. 整理本周记录。\n";
            let content = format!("{title}\n{tag} 2026-11-27\n{}", line.repeat(4 + i % 28));
            assert!((200..=2048).contains(&content.len()));
            let id = format!("n{i:05}");
            let folded = content.to_ascii_lowercase();
            for (k, query) in queries.iter().enumerate() {
                if folded.contains(&query.to_ascii_lowercase()) {
                    matches[k].push(id.clone());
                }
            }
            let (title, preview) = compute_title_and_preview(&content);
            insert
                .execute(params![
                    id,
                    content,
                    title,
                    preview,
                    1_795_737_600_000_i64 + i as i64
                ])
                .unwrap();
        }
        drop(insert);
        tx.commit().unwrap();
    }
    for ids in &mut matches {
        ids.reverse();
    }
    assert_eq!(matches[3].len(), 1);
    let db = Database::new(path);
    let mut times = Vec::new();
    for i in 0..40 {
        let k = i % queries.len();
        let start = Instant::now();
        let result = list(&db, queries[k]);
        times.push(start.elapsed());
        let ids: Vec<_> = result
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, matches[k]);
    }
    for (k, query) in queries.iter().enumerate() {
        let mut group: Vec<_> = times
            .iter()
            .skip(k)
            .step_by(queries.len())
            .copied()
            .collect();
        group.sort_unstable();
        println!(
            "query={query:?} matches={} samples={} p50={:?} max={:?}",
            matches[k].len(),
            group.len(),
            percentile(&group, 50),
            group.last().unwrap()
        );
    }
    times.sort_unstable();
    println!(
        "search notes=10000 requests=40 p50={:?} p95={:?} max={:?}",
        percentile(&times, 50),
        percentile(&times, 95),
        times.last().unwrap()
    );
    let relax = std::env::var_os("CI").is_none()
        && std::env::var("JOTMORI_RELAX_PERF").as_deref() == Ok("1");
    let limit = Duration::from_millis(if relax { 200 } else { 50 });
    assert!(percentile(&times, 95) <= limit);
}

#[test]
fn concurrent_wal_reads_and_backup_keep_writer_bounded() {
    let _trial = isolated_trial();
    let dir = tempdir().unwrap();
    let path = dir.path().join("wal.db");
    let backup_path = dir.path().join("backup.db");
    let mut store = Store::open(&path).unwrap();
    let id = store.create().unwrap().id;
    let seed = store.create().unwrap().id;
    store
        .save(&seed, &"background\n".repeat(32_768), 1, 0, 0)
        .unwrap();
    let db = Database::new(path.clone());
    assert_eq!(list(&db, "").as_array().unwrap().len(), 2);
    let (backup_ready, wait_backup) = mpsc::channel();
    let (reader_ready, wait_reader) = mpsc::channel();
    let (read_during, wait_read_during) = mpsc::sync_channel(1);
    let timeout = Duration::from_secs(20);
    let (mut times, reads, peak) = thread::scope(|scope| {
        // Dropping this sender also stops the reader if the writer panics.
        let (running, writer_stopped) = mpsc::channel::<()>();
        let (progress, writer_progress) = mpsc::channel();
        let target_id = &id;
        let reader = scope.spawn(move || {
            let mut count = 0;
            loop {
                let rows = list(&db, "revision");
                count += 1;
                if count == 1 {
                    reader_ready.send(()).unwrap();
                }
                if rows[0]["id"].as_str() == Some(target_id.as_str()) {
                    let _ = read_during.try_send(());
                }
                if writer_stopped.try_recv() == Err(mpsc::TryRecvError::Disconnected) {
                    break;
                }
            }
            count
        });
        let source_path = &path;
        let dest_path = &backup_path;
        let backup = scope.spawn(move || {
            let src = Store::open_readonly(source_path).unwrap();
            // Keep the same snapshot while copy steps span the entire write burst.
            src.execute_batch("BEGIN").unwrap();
            let pinned: i64 = src
                .query_row("SELECT sum(revision) FROM notes", [], |r| r.get(0))
                .unwrap();
            assert_eq!(pinned, 1);
            let mut dest = Connection::open(dest_path).unwrap();
            let copy = Backup::new(&src, &mut dest).unwrap();
            assert_eq!(copy.step(1).unwrap(), StepResult::More);
            backup_ready.send(()).unwrap();
            for milestone in [1, 50, 100, 150, 200] {
                assert_eq!(writer_progress.recv().unwrap(), milestone);
                assert_eq!(copy.step(4).unwrap(), StepResult::More);
            }
            loop {
                match copy.step(4).unwrap() {
                    StepResult::Done => break,
                    StepResult::More => thread::yield_now(),
                    other => panic!("unexpected backup step {other:?}"),
                }
            }
            drop(copy);
            integrity(&dest);
        });
        wait_reader.recv_timeout(timeout).unwrap();
        wait_backup.recv_timeout(timeout).unwrap();
        let wal = path.with_file_name("wal.db-wal");
        let mut peak = 0;
        let mut times = Vec::new();
        for revision in 1..=200 {
            let body = format!("revision {revision}\n{}", "工作记录".repeat(128));
            let start = Instant::now();
            let ack = store.save(&id, &body, revision, 0, 0).unwrap();
            times.push(start.elapsed());
            assert_eq!(ack["committed"], true);
            assert_eq!(ack["revision"], revision);
            peak = peak.max(fs::metadata(&wal).unwrap().len());
            if revision == 1 || revision % 50 == 0 {
                progress.send(revision).unwrap();
            }
            if revision == 1 {
                wait_read_during.recv_timeout(timeout).unwrap();
            }
        }
        drop(running);
        let reads = reader.join().unwrap();
        backup.join().unwrap();
        (times, reads, peak)
    });
    assert_eq!(store.get(&id).unwrap().revision, 200);
    integrity(&Store::open_readonly(&path).unwrap());
    let snapshot = Store::open(&backup_path).unwrap();
    assert_eq!(snapshot.get(&id).unwrap().revision, 0);
    assert_eq!(
        snapshot.get(&seed).unwrap().content,
        store.get(&seed).unwrap().content
    );
    times.sort_unstable();
    println!(
        "WAL commits=200 reads={reads} writer_p95={:?} writer_p99={:?} peak_bytes={peak} source_and_backup_integrity=ok",
        percentile(&times, 95), percentile(&times, 99)
    );
    // The backup keeps its read transaction until revision 200 commits. A
    // writer blocked on that reader cannot satisfy the progress handshake.
    assert!((1..=16 * 1024 * 1024).contains(&peak));
}

fn body(trial: usize, revision: usize) -> String {
    format!(
        "# Trial {trial} / {revision}\r\n税 📝\n{}",
        "line\n".repeat(1024 + revision % 10)
    )
}

#[test]
#[ignore = "subprocess entry point for sigkill_mid_migration_and_writes_recovers_cleanly"]
fn w2f_crash_child() {
    let path = std::env::var_os("W2F_CRASH_DB").unwrap();
    let trial = std::env::var("W2F_CRASH_TRIAL").unwrap().parse().unwrap();
    let mut store = Store::open(Path::new(&path)).unwrap();
    println!("OPEN");
    std::io::stdout().flush().unwrap();
    if trial == 10 {
        loop {
            thread::park();
        }
    }
    let mut ids = Vec::new();
    for revision in 1.. {
        if revision % 7 == 1 {
            ids.push(store.create().unwrap().id);
        }
        let id = ids[(revision - 1) % ids.len()].clone();
        let ack = store
            .save(&id, &body(trial, revision), revision as i64, 0, 0)
            .unwrap();
        assert_eq!(ack["committed"], true);
        println!("ACK {revision} {id}");
        std::io::stdout().flush().unwrap();
        store
            .dispatch(Request::Snapshot {
                id,
                revision: Some(revision as i64),
                reason: "interval".into(),
            })
            .unwrap();
    }
}

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn child(path: &Path, trial: usize) -> (Running, mpsc::Receiver<String>) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "w2f_crash_child", "--ignored", "--nocapture"])
        .env("W2F_CRASH_DB", path)
        .env("W2F_CRASH_TRIAL", trial.to_string())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let out = child.stdout.take().unwrap();
    let (send, recv) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    (Running(child), recv)
}

fn kill(child: &mut Running) {
    child.0.kill().unwrap();
    let status = child.0.wait().unwrap();
    assert!(!status.success());
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(9));
    }
}

fn seed_v1(path: &Path) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE notes(id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL, deleted_at INTEGER, selection_start INTEGER NOT NULL DEFAULT 0, selection_end INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL REFERENCES notes(id),
          content TEXT NOT NULL,created_at INTEGER NOT NULL,reason TEXT NOT NULL);
        CREATE INDEX versions_note ON versions(note_id,id DESC);
        CREATE INDEX notes_updated ON notes(deleted_at,updated_at DESC);
        CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        PRAGMA user_version=1;
        WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<12000)
        INSERT INTO notes(id,content,revision,updated_at)
        SELECT 'old-'||i,'旧 '||i||char(10)||'draft',7,i FROM seq;
        INSERT INTO versions(note_id,content,created_at,reason) VALUES ('old-1','旧版本',1,'history');
        INSERT INTO settings VALUES ('active_id','old-1');").unwrap();
}

fn check_schema(conn: &Connection, version: i64) {
    integrity(conn);
    let actual: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(actual, version);
    let columns: i64 = conn
        .query_row(
            "SELECT count(*) FROM pragma_table_info('notes')
        WHERE name IN ('starred','title','preview')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let index: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='notes_order' AND type='index')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(columns, if version == 1 { 0 } else { 3 });
    assert_eq!(index, version == 2);
    let expected = "SELECT count(*) FROM notes WHERE id='old-'||updated_at AND revision=7 AND content='旧 '||updated_at||char(10)||'draft'";
    let sql = if version == 2 {
        format!("{expected} AND starred=0 AND title='旧 '||updated_at AND preview='draft'")
    } else {
        expected.into()
    };
    let count: i64 = conn.query_row(&sql, [], |r| r.get(0)).unwrap();
    assert_eq!(count, 12_000);
    assert!(conn
        .prepare("SELECT 1 FROM versions WHERE note_id='old-1' AND content='旧版本'")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(conn
        .prepare("SELECT 1 FROM settings WHERE key='active_id' AND value='old-1'")
        .unwrap()
        .exists([])
        .unwrap());
}

#[test]
fn sigkill_mid_migration_and_writes_recovers_cleanly() {
    let _trial = isolated_trial();
    for (trial, cutoff) in [3, 11, 27].into_iter().enumerate() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("notes.db");
        let (mut process, lines) = child(&path, trial);
        let mut receipts = Vec::new();
        while receipts.len() < cutoff {
            let line = lines.recv_timeout(Duration::from_secs(15)).unwrap();
            if line.starts_with("ACK ") {
                receipts.push(line);
            }
        }
        kill(&mut process);
        receipts.extend(lines.into_iter().filter(|line| line.starts_with("ACK ")));
        let store = Store::open(&path).unwrap();
        let raw = Store::open_readonly(&path).unwrap();
        integrity(&raw);
        for (index, line) in receipts.iter().enumerate() {
            let fields: Vec<_> = line.split_whitespace().collect();
            let revision = index + 1;
            assert_eq!(fields[1], revision.to_string());
            let note = store.get(fields[2]).unwrap();
            // The child can die after COMMIT and before printing its final ACK.
            assert!((revision as i64..=receipts.len() as i64 + 1).contains(&note.revision));
            assert_eq!(note.content, body(trial, note.revision as usize));
            if note.revision != revision as i64 {
                let archived = raw
                    .prepare("SELECT 1 FROM versions WHERE note_id=?1 AND content=?2")
                    .unwrap()
                    .exists(params![note.id, body(trial, revision)])
                    .unwrap();
                assert!(
                    archived,
                    "missing acknowledged revision {revision} of {}",
                    note.id
                );
            }
        }
        println!(
            "write crash trial={trial} acknowledged={} recovered={}",
            receipts.len(),
            receipts.len()
        );
    }
    for after_commit in [false, true] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("notes.db");
        seed_v1(&path);
        // A v1 reader in rollback-journal mode allows BEGIN IMMEDIATE and
        // backup publication, then holds the migration short of COMMIT.
        let guard = (!after_commit).then(|| {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("PRAGMA journal_mode=DELETE; BEGIN; SELECT id FROM notes LIMIT 1")
                .unwrap();
            conn
        });
        let (mut process, lines) = child(&path, 10);
        if after_commit {
            while lines.recv_timeout(Duration::from_secs(15)).unwrap() != "OPEN" {}
        } else {
            // Publication happens inside Store::open's IMMEDIATE transaction, before backfill.
            let backup = path.with_added_extension("v1.bak");
            let deadline = Instant::now() + Duration::from_secs(15);
            while !backup.exists() {
                assert!(process.0.try_wait().unwrap().is_none() && Instant::now() < deadline);
                thread::sleep(Duration::from_millis(1));
            }
        }
        kill(&mut process);
        drop(guard);
        let raw = Store::open_readonly(&path).unwrap();
        let version: i64 = raw
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        check_schema(&raw, version);
        assert_eq!(version, if after_commit { 2 } else { 1 });
        drop(raw);
        Store::open(&path).unwrap();
        check_schema(&Store::open_readonly(&path).unwrap(), 2);
        println!("migration crash after_commit={after_commit} interrupted_schema=v{version} reopened=v2 rows=12000");
    }
}
