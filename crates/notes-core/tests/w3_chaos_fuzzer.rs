//! Seeded integration properties. New UUIDs are opaque handles; all random choices
//! use creation order so neither wall time nor HashMap iteration changes a replay.
use futures_executor::block_on;
use notes_core::{
    geometry::{fit, WorkArea},
    maintenance::{
        export_all_zip, hot_backup, restore_backup_to_dir, ImportConflictPolicy, ImportInput,
    },
    Database, Geometry, Request, Store,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    future::Future,
    path::Path,
    task::{Context, Poll, Waker},
    time::Instant,
};
use tempfile::tempdir;

const STATE_SEED: u64 = 0x32da_7aba;
const FILE_SEED: u64 = 0x32ba_c4ed;
const GEOMETRY_SEED: u64 = 0x32f1_7000;

struct Rng(u64);
impl Rng {
    fn pick(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as usize
    }

    fn shuffle<T>(&mut self, values: &mut [T]) {
        for i in (1..values.len()).rev() {
            values.swap(i, self.pick(i + 1));
        }
    }
}

fn run(db: &Database, request: Request) -> Value {
    block_on(db.request(request)).unwrap()
}

fn string(v: &Value) -> String {
    v.as_str().unwrap().to_owned()
}

fn array(v: &Value) -> &[Value] {
    v.as_array().unwrap()
}

#[derive(Debug, Default)]
struct OracleNote {
    content: String,
    revision: i64,
    selection: (i64, i64),
    starred: bool,
    deleted: bool,
    versions: Vec<(i64, String, String)>,
}

impl OracleNote {
    fn select(&mut self, start: i64, end: i64) {
        let len = self.content.encode_utf16().count() as i64;
        self.selection = (start.clamp(0, len), end.max(start).clamp(0, len));
    }
}

#[derive(Default)]
struct Oracle {
    notes: HashMap<String, OracleNote>,
    order: Vec<String>,
    active: String,
    scratchpad: String,
    theme: String,
    next_version: i64,
}

impl Oracle {
    fn ids(&self, predicate: impl Fn(&OracleNote) -> bool) -> Vec<String> {
        self.order
            .iter()
            .filter(|id| self.notes.get(*id).is_some_and(&predicate))
            .cloned()
            .collect()
    }

    fn insert(&mut self, id: String, content: String, reason: &str) {
        assert!(!self.order.contains(&id), "reused note identity");
        self.order.push(id.clone());
        self.notes.insert(
            id.clone(),
            OracleNote {
                content,
                ..Default::default()
            },
        );
        self.snapshot(&id, reason, false);
    }

    fn snapshot(&mut self, id: &str, reason: &str, deduplicate: bool) -> bool {
        let note = self.notes.get_mut(id).unwrap();
        if deduplicate && note.versions.last().is_some_and(|v| v.1 == note.content) {
            return false;
        }
        self.next_version += 1;
        note.versions
            .push((self.next_version, note.content.clone(), reason.into()));
        if note.versions.len() > 200 {
            note.versions.remove(0);
        }
        true
    }

    fn search(&self, db: &Database, step: usize) {
        let deleted = step & 1 != 0;
        let starred = step & 2 != 0;
        let tag = (step & 4 != 0).then_some("alpha");
        let query = if step & 8 != 0 { "needle" } else { "" };
        let hits = run(
            db,
            Request::SearchNotes {
                query: query.into(),
                deleted,
                tag: tag.map(str::to_owned),
                starred_only: starred,
                limit: None,
                backlink_target: None,
                open_tasks_only: false,
                sort_by_title: false,
            },
        );
        let mut expected = self.ids(|n| {
            n.deleted == deleted
                && (!starred || n.starred)
                && (tag.is_none() || n.content.split_whitespace().any(|s| s == "#alpha"))
                && n.content.contains(query)
        });
        let mut actual: Vec<_> = array(&hits).iter().map(|h| string(&h["id"])).collect();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected);
    }

    fn history(&self, db: &Database) -> bool {
        let request = || Request::SearchHistory {
            query: "needle".into(),
            limit: Some(self.notes.len() + 1),
        };
        let mut pending = Box::pin(db.request(request()));
        let raced = match pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(result) => result.unwrap(),
            Poll::Pending => {
                // The request is enqueued on the independent history worker.
                db.cancel_history_search();
                block_on(pending).unwrap()
            }
        };
        let cancelled = raced["cancelled"].as_bool().unwrap();
        if !cancelled {
            self.check_history(&raced);
        }
        self.check_history(&run(db, request()));
        cancelled
    }

    fn check_history(&self, result: &Value) {
        assert_eq!(result["cancelled"], false);
        assert_eq!(
            result["scanned_versions"],
            self.notes.values().map(|n| n.versions.len()).sum::<usize>()
        );
        let expected: BTreeMap<_, _> = self
            .notes
            .iter()
            .filter_map(|(id, n)| {
                let last = n.versions.iter().rev().find(|v| v.1.contains("needle"))?;
                Some((
                    id.clone(),
                    (last.0, !n.deleted && n.content.contains("needle")),
                ))
            })
            .collect();
        let hits = array(&result["hits"]);
        let actual: BTreeMap<_, _> = hits
            .iter()
            .map(|h| {
                (
                    string(&h["note_id"]),
                    (
                        h["version_id"].as_i64().unwrap(),
                        h["still_in_current"].as_bool().unwrap(),
                    ),
                )
            })
            .collect();
        assert_eq!(hits.len(), expected.len());
        assert_eq!(actual, expected);
    }

    fn verify(&self, db: &Database, conn: &Connection, step: usize) {
        // Bootstrap can repair active_id. Read persisted settings before any such repair.
        let settings = block_on(db.call(|s| s.settings())).unwrap();
        assert_eq!(
            (settings.active_id, settings.scratchpad_id, settings.theme),
            (
                self.active.clone(),
                self.scratchpad.clone(),
                self.theme.clone()
            )
        );
        assert!(!self.notes[&self.active].deleted);
        let mut stmt = conn.prepare_cached("SELECT id, content, revision, selection_start, selection_end, starred, deleted_at IS NOT NULL FROM notes").unwrap();
        let mut rows = stmt.query([]).unwrap();
        let mut count = 0;
        while let Some(row) = rows.next().unwrap() {
            let id: String = row.get(0).unwrap();
            let n = &self.notes[&id];
            let body: String = row.get(1).unwrap();
            let start: i64 = row.get(3).unwrap();
            let end: i64 = row.get(4).unwrap();
            assert!(0 <= start && start <= end && end <= body.encode_utf16().count() as i64);
            assert_eq!(
                (
                    &body,
                    row.get::<_, i64>(2).unwrap(),
                    (start, end),
                    row.get::<_, bool>(5).unwrap(),
                    row.get::<_, bool>(6).unwrap()
                ),
                (&n.content, n.revision, n.selection, n.starred, n.deleted),
                "note {id}"
            );
            count += 1;
        }
        assert_eq!(count, self.notes.len());
        let mut stmt = conn
            .prepare_cached("SELECT id, note_id, content, reason FROM versions ORDER BY id")
            .unwrap();
        let actual: Vec<(i64, String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let mut expected = Vec::new();
        for (id, note) in &self.notes {
            for (version, content, reason) in &note.versions {
                expected.push((*version, id.clone(), content.clone(), reason.clone()));
            }
        }
        expected.sort_by_key(|v| v.0);
        assert_eq!(actual, expected);
        self.search(db, step);
        let integrity = run(db, Request::IntegrityCheck);
        assert_eq!(integrity["quick_check"], "ok");
        assert_eq!(integrity["foreign_key_ok"], true);
    }
}

#[derive(Clone, Copy, Debug)]
enum Op {
    Create,
    Save,
    Retry,
    Stale,
    Conflict,
    Selection,
    Snapshot,
    Star,
    Trash,
    Restore,
    Purge,
    Empty,
    StaleEmpty,
    Append,
    Import(ImportConflictPolicy),
    Version,
    CopyVersion,
    Search,
    Tags,
    History,
    Theme,
}

use ImportConflictPolicy::{CreateNew, OverwriteByTitle, SkipDuplicate};

fn import_pair(db: &Database, m: &mut Oracle, policy: ImportConflictPolicy, step: usize) {
    let first = format!("import {step}\nneedle #alpha");
    let second = format!("import {step}\nchanged");
    let files = [&first, &second]
        .map(|content| ImportInput {
            filename: "note.md".into(),
            content: content.clone(),
        })
        .into();
    let report = run(db, Request::ImportFiles { files, policy });
    let ids = array(&report["imported_ids"]);
    assert_eq!(
        report["skipped"],
        usize::from(matches!(policy, SkipDuplicate))
    );
    assert_eq!(
        report["overwritten"],
        usize::from(matches!(policy, OverwriteByTitle))
    );
    assert_eq!(
        ids.len(),
        if matches!(policy, SkipDuplicate) {
            1
        } else {
            2
        }
    );
    let id = string(&ids[0]);
    m.insert(id.clone(), first, "import");
    match policy {
        CreateNew => m.insert(string(&ids[1]), second, "import"),
        SkipDuplicate => (),
        OverwriteByTitle => {
            assert_eq!(ids[1], id);
            m.snapshot(&id, "before_import", false);
            let n = m.notes.get_mut(&id).unwrap();
            n.content = second;
            n.revision += 1;
            m.snapshot(&id, "import", false);
        }
    }
}

fn trash(db: &Database, m: &mut Oracle, id: String) {
    let next = run(
        db,
        Request::TrashNote {
            id: id.clone(),
            revision: m.notes[&id].revision,
        },
    );
    m.snapshot(&id, "delete", true);
    m.notes.get_mut(&id).unwrap().deleted = true;
    let live = m.ids(|n| !n.deleted);
    if live.is_empty() {
        m.active = string(&next["id"]);
        m.insert(m.active.clone(), String::new(), "create");
    } else if m.active == id {
        // The generator removes the active note only when the successor is unique.
        assert_eq!(live.len(), 1);
        m.active.clone_from(&live[0]);
    }
    assert_eq!(next["id"], m.active);
}

fn operate(db: &Database, m: &mut Oracle, rng: &mut Rng, op: Op, step: usize) -> bool {
    let live = m.ids(|n| !n.deleted);
    let mut id = live[rng.pick(live.len())].clone();
    let trashed = m.ids(|n| n.deleted);
    let n = &m.notes[&id];
    let rev = n.revision;
    match op {
        Op::Create => {
            let v = run(db, Request::CreateNote);
            m.active = string(&v["id"]);
            m.insert(m.active.clone(), String::new(), "create");
        }
        Op::Save | Op::Retry | Op::Stale | Op::Conflict => {
            let min_rev = if matches!(op, Op::Stale) { 2 } else { 1 };
            let candidates = m.ids(|n| !n.deleted && n.revision >= min_rev);
            let op = if matches!(op, Op::Save) || candidates.is_empty() {
                Op::Save
            } else {
                id = candidates[rng.pick(candidates.len())].clone();
                op
            };
            let n = m.notes.get_mut(&id).unwrap();
            let content = match op {
                Op::Retry => n.content.clone(),
                _ => format!("笔记 {step} 🧑‍💻\nneedle #alpha"),
            };
            let revision = match op {
                Op::Save => n.revision + 1,
                Op::Stale => n.revision - 1,
                _ => n.revision,
            };
            let start = rng.pick(64) as i64 - 8;
            let end = rng.pick(80) as i64 - 8;
            let result = block_on(db.request(Request::SaveNote {
                id,
                content: content.clone(),
                revision,
                selection_start: start,
                selection_end: end,
                base_revision: None,
                writer_id: None,
            }));
            if matches!(op, Op::Conflict) {
                assert!(result.unwrap_err().contains("修订冲突"));
            } else {
                if matches!(op, Op::Save) {
                    n.content = content;
                    n.revision = revision;
                    n.select(start, end);
                }
                assert_eq!(
                    result.unwrap(),
                    json!({"revision":n.revision, "committed":revision==n.revision, "wrote":matches!(op, Op::Save)})
                );
            }
        }
        Op::Selection => {
            let start = rng.pick(65) as i64 - 6;
            let end = rng.pick(80) as i64 - 6;
            let revision = rev - rng.pick(2) as i64;
            run(
                db,
                Request::SaveSelection {
                    id: id.clone(),
                    revision,
                    selection_start: start,
                    selection_end: end,
                },
            );
            if revision == rev {
                m.notes.get_mut(&id).unwrap().select(start, end);
            }
        }
        Op::Snapshot => {
            let result = run(
                db,
                Request::Snapshot {
                    id: id.clone(),
                    revision: Some(rev),
                    reason: "hide".into(),
                },
            );
            assert_eq!(result["inserted"], m.snapshot(&id, "hide", true));
        }
        Op::Star => {
            let starred = !n.starred;
            run(
                db,
                Request::SetStarred {
                    id: id.clone(),
                    starred,
                },
            );
            m.notes.get_mut(&id).unwrap().starred = starred;
        }
        Op::Trash => {
            if live.len() > 2 && id == m.active {
                id = live.into_iter().find(|i| *i != m.active).unwrap();
            }
            trash(db, m, id);
        }
        Op::Purge | Op::Restore => {
            if !trashed.is_empty() {
                id = trashed[rng.pick(trashed.len())].clone();
            }
            if matches!(op, Op::Purge) {
                let result = block_on(db.request(Request::PurgeNote {
                    id: id.clone(),
                    expected_deleted_at: None,
                }));
                if m.notes[&id].deleted {
                    let n = m.notes.remove(&id).unwrap();
                    assert_eq!(
                        result.unwrap(),
                        json!({"purged_notes":1, "purged_versions":n.versions.len()})
                    );
                } else {
                    assert!(result.is_err());
                }
            } else {
                run(db, Request::RestoreNote { id: id.clone() });
                m.notes.get_mut(&id).unwrap().deleted = false;
            }
        }
        Op::Empty | Op::StaleEmpty => {
            let mut ids = trashed.clone();
            rng.shuffle(&mut ids);
            if matches!(op, Op::StaleEmpty) {
                ids.push(id);
            }
            let result = block_on(db.request(Request::EmptyTrash {
                expected_ids: ids,
                expected_tokens: None,
            }));
            if matches!(op, Op::StaleEmpty) {
                assert!(result.is_err());
            } else {
                let versions: usize = trashed
                    .iter()
                    .map(|id| m.notes.remove(id).unwrap().versions.len())
                    .sum();
                assert_eq!(
                    result.unwrap(),
                    json!({"purged_notes":trashed.len(), "purged_versions":versions})
                );
            }
        }
        Op::Append => {
            let clip = format!("片段 {step}\nneedle #alpha");
            let reply = run(
                db,
                Request::AppendScratchpad {
                    text: format!(" {}  ", clip.replace('\n', "\r\n")),
                },
            );
            let created = m.notes.get(&m.scratchpad).is_none_or(|n| n.deleted);
            assert_eq!(reply["created"], created);
            if created {
                m.scratchpad = string(&reply["note"]["id"]);
                m.insert(m.scratchpad.clone(), String::new(), "create");
            }
            assert_eq!(reply["note"]["id"], m.scratchpad);
            let n = m.notes.get_mut(&m.scratchpad).unwrap();
            if n.content.is_empty() {
                let len = clip.encode_utf16().count() as i64;
                n.selection = (len, len);
            } else {
                while !n.content.ends_with("\n\n") {
                    n.content.push('\n');
                }
            }
            n.content.push_str(&clip);
            n.revision += 1;
            m.snapshot(&m.scratchpad.clone(), "capture", true);
        }
        Op::Import(policy) => import_pair(db, m, policy, step),
        Op::Version | Op::CopyVersion => {
            let (version_id, content, _) = n.versions[rng.pick(n.versions.len())].clone();
            if matches!(op, Op::Version) {
                run(
                    db,
                    Request::RestoreVersion {
                        id: id.clone(),
                        version_id,
                        expected_revision: rev,
                    },
                );
                m.snapshot(&id, "before_restore", true);
                let n = m.notes.get_mut(&id).unwrap();
                n.revision += 1;
                n.content = content;
                n.selection = (0, 0);
                m.snapshot(&id, "restore", true);
            } else {
                let v = run(db, Request::RestoreVersionAsNewNote { id, version_id });
                m.active = string(&v["id"]);
                m.insert(m.active.clone(), content, "restore_as_new");
            }
        }
        Op::Search => m.search(db, rng.pick(16)),
        Op::Tags => {
            let count = m
                .ids(|n| !n.deleted && n.content.split_whitespace().any(|s| s == "#alpha"))
                .len();
            let expected = if count == 0 {
                json!([])
            } else {
                json!([{"tag":"alpha", "count":count}])
            };
            assert_eq!(run(db, Request::ListTags), expected);
        }
        Op::History => return m.history(db),
        Op::Theme => {
            m.theme = ["system", "light", "dark"][rng.pick(3)].into();
            run(
                db,
                Request::SetTheme {
                    theme: m.theme.clone(),
                },
            );
        }
    }
    false
}

#[test]
fn differential_wal_state_machine() {
    use Op::*;
    let started = Instant::now();
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut db = Database::new(path.clone());
    let first = string(
        &run(
            &db,
            Request::Bootstrap {
                include_notes: None,
            },
        )["active"]["id"],
    );
    let mut m = Oracle {
        active: first.clone(),
        theme: "system".into(),
        ..Default::default()
    };
    m.insert(first, String::new(), "create");
    let mut rng = Rng(STATE_SEED);
    let mut read = db.open_readonly().unwrap();
    assert_eq!(
        read.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    let mut deck = [
        Create,
        Save,
        Save,
        Save,
        Retry,
        Stale,
        Conflict,
        Selection,
        Snapshot,
        Star,
        Trash,
        Trash,
        Trash,
        Restore,
        Purge,
        Empty,
        StaleEmpty,
        Append,
        Import(CreateNew),
        Import(SkipDuplicate),
        Import(OverwriteByTitle),
        Version,
        CopyVersion,
        Search,
        Tags,
        History,
        Theme,
    ];
    let mut step = 0;
    let mut cancellations = 0;
    for _ in 0..24 {
        rng.shuffle(&mut deck);
        for op in deck {
            step += 1;
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                cancellations += usize::from(operate(&db, &mut m, &mut rng, op, step));
                m.verify(&db, &read, step);
            }));
            assert!(
                result.is_ok(),
                "replay seed={STATE_SEED:#x} step={step} op={op:?}"
            );
        }
        // The final read-only connection can leave a valid WAL on disk.
        // Prove the old workers released the database with an exclusive lock.
        let witness = Connection::open(&path).unwrap();
        witness
            .pragma_update(None, "locking_mode", "EXCLUSIVE")
            .unwrap();
        witness.busy_timeout(std::time::Duration::ZERO).unwrap();
        let exclusive = "BEGIN EXCLUSIVE; SELECT count(*) FROM notes; COMMIT";
        let busy = witness.execute_batch(exclusive).unwrap_err();
        assert_eq!(
            busy.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        drop(read);
        drop(db);
        witness
            .busy_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        witness.execute_batch(exclusive).unwrap();
        drop(witness);
        db = Database::new(path.clone());
        run(&db, Request::DbInfo);
        read = db.open_readonly().unwrap();
        m.verify(&db, &read, step);
    }
    assert!(
        cancellations > 0,
        "no history request observed cancellation"
    );
    eprintln!(
        "{step} state transitions, 24 reopens, {cancellations} cancelled searches in {:?}",
        started.elapsed()
    );
}

fn directory_names(path: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn corrupted_backups_are_rejected_atomically() {
    let started = Instant::now();
    let dir = tempdir().unwrap();
    let live_path = dir.path().join("live/notes.db");
    let mut live = Store::open(&live_path).unwrap();
    let id = live.create().unwrap().id;
    live.save(&id, "已确认 📝", 1, 0, 3).unwrap();
    let before = live.get(&id).unwrap();
    let good = dir.path().join("good.db");
    hot_backup(&live_path, &good, 32, None).unwrap();
    let control = restore_backup_to_dir(&good, &dir.path().join("control")).unwrap();
    assert_eq!(
        Store::open(&control.db_path).unwrap().get(&id).unwrap(),
        before
    );
    let bytes = fs::read(&good).unwrap();
    let healthy = Connection::open(&good).unwrap();
    let page_size = healthy
        .query_row("PRAGMA page_size", [], |r| r.get::<_, u32>(0))
        .unwrap() as usize;
    let mut roots: Vec<usize> = healthy
        .prepare("SELECT rootpage FROM sqlite_schema WHERE rootpage > 1 ORDER BY rootpage")
        .unwrap()
        .query_map([], |r| Ok(r.get::<_, u32>(0)? as usize))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    roots.push(1);
    drop(healthy);
    let input = dir.path().join("input");
    let output = dir.path().join("output");
    fs::create_dir(&input).unwrap();
    fs::create_dir(&output).unwrap();
    let suspect = input.join("candidate.db");
    let mut rng = Rng(FILE_SEED);
    for case in 0..36 {
        let mut damaged = bytes.clone();
        let sql = match case % 6 {
            0 => {
                damaged.truncate(rng.pick(bytes.len() / page_size) *
                    page_size + rng.pick(32));
                None
            }
            1 => { damaged[rng.pick(16)] ^= 1 << rng.pick(8); None }
            2 => {
                // Mutate a b-tree page type. Random changes to unused padding or note
                // text could still be a valid, structurally consistent database.
                let root = roots[rng.pick(roots.len())];
                let offset = if root == 1 { 100 } else { (root - 1) * page_size };
                damaged[offset] ^= 1 << (4 + rng.pick(4));
                None
            }
            3 =>
                Some(["DROP TABLE settings",
                "DROP TABLE versions"][rng.pick(2)]),
            4 => Some("PRAGMA user_version=99"),
            _ =>
                Some("PRAGMA foreign_keys=OFF; INSERT INTO versions(note_id,content,created_at,reason) VALUES('missing','orphan',0,'idle')"),
        };
        fs::write(&suspect, damaged).unwrap();
        if let Some(sql) = sql {
            Connection::open(&suspect)
                .unwrap()
                .execute_batch(sql)
                .unwrap();
        }
        let result = restore_backup_to_dir(&suspect, &output);
        assert!(
            result.is_err(),
            "accepted seed={FILE_SEED:#x} case={case}: {result:?}"
        );
        assert!(
            directory_names(&output).is_empty(),
            "restore residue at case {case}"
        );
        assert_eq!(
            directory_names(&input),
            ["candidate.db"],
            "source residue at case {case}"
        );
        assert_eq!(live.get(&id).unwrap(), before);
        let report = live.dispatch(Request::IntegrityCheck).unwrap();
        assert_eq!(report["quick_check"], "ok");
        assert_eq!(report["foreign_key_ok"], true);
    }
    drop(live);
    assert_eq!(Store::open(&live_path).unwrap().get(&id).unwrap(), before);
    eprintln!(
        "36 rejected backup inputs and 1 valid restore in {:?}",
        started.elapsed()
    );
}

fn u16_at(data: &[u8], p: usize) -> usize {
    u16::from_le_bytes(data[p..p + 2].try_into().unwrap()) as usize
}

fn u32_at(data: &[u8], p: usize) -> u32 {
    u32::from_le_bytes(data[p..p + 4].try_into().unwrap())
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

// Walk the central directory, following each offset back to its local record.
// Check that local records account for every byte before the directory.
fn stored_entries(bytes: &[u8]) -> BTreeMap<String, &[u8]> {
    let end = bytes.len() - 22;
    assert_eq!(u32_at(bytes, end), 0x06054b50);
    assert_eq!(u32_at(bytes, end + 4), 0);
    assert_eq!(u16_at(bytes, end + 20), 0);
    let count = u16_at(bytes, end + 10);
    assert_eq!(count, u16_at(bytes, end + 8));
    let directory = u32_at(bytes, end + 16) as usize;
    assert_eq!(directory + u32_at(bytes, end + 12) as usize, end);
    let mut central = directory;
    let mut entries = BTreeMap::new();
    let mut ranges = Vec::new();
    for _ in 0..count {
        assert_eq!(u32_at(bytes, central), 0x02014b50);
        let local = u32_at(bytes, central + 42) as usize;
        assert_eq!(u32_at(bytes, local), 0x04034b50);
        for (offset, expected) in [(6, 0x0800), (8, 0)] {
            assert_eq!(u16_at(bytes, local + offset), expected);
            assert_eq!(u16_at(bytes, central + offset + 2), expected);
        }
        let name_len = u16_at(bytes, central + 28);
        let name = &bytes[central + 46..central + 46 + name_len];
        assert_eq!(u16_at(bytes, local + 26), name_len);
        assert_eq!(&bytes[local + 30..local + 30 + name_len], name);
        let start = local + 30 + name_len + u16_at(bytes, local + 28);
        let len = u32_at(bytes, central + 24);
        assert_eq!(u32_at(bytes, central + 20), len);
        assert_eq!(u32_at(bytes, local + 18), len);
        assert_eq!(u32_at(bytes, local + 22), len);
        let stop = start + len as usize;
        let body = &bytes[start..stop];
        let crc = crc32(body);
        assert_eq!(u32_at(bytes, central + 16), crc);
        assert_eq!(u32_at(bytes, local + 14), crc);
        assert!(entries
            .insert(std::str::from_utf8(name).unwrap().to_owned(), body)
            .is_none());
        ranges.push((local, stop));
        central += 46 + name_len + u16_at(bytes, central + 30) + u16_at(bytes, central + 32);
    }
    ranges.sort_unstable();
    let mut pos = 0;
    for (local, stop) in ranges {
        assert_eq!(pos, local);
        pos = stop;
    }
    assert_eq!(pos, directory);
    assert_eq!(central, end);
    entries
}

#[test]
fn zip_titles_and_manifest_roundtrip() {
    let started = Instant::now();
    assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
    let mut rng = Rng(FILE_SEED);
    let mut titles = vec![
        "CON",
        "COM0",
        "LPT9",
        "NUL",
        "tail...  ",
        "中文",
        "👩‍💻",
        "same",
        "same",
        "a/b\\c",
        "com0.ext",
        "LPT9.txt",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    titles.extend(["界".repeat(200), "a".repeat(200)]);
    let mut expected = BTreeMap::new();
    let zip = dir.path().join("export.zip");
    for batch in 0..4 {
        rng.shuffle(&mut titles);
        for (index, title) in titles.iter().enumerate() {
            let note = store.create().unwrap();
            let body = format!("{title}\n正文 {batch}-{index} 👩‍💻");
            store.save(&note.id, &body, 1, 0, 0).unwrap();
            // Always leave the first note live so trashing cannot generate a replacement.
            let deleted = index > 0 && rng.pick(4) == 0;
            if deleted {
                store
                    .dispatch(Request::TrashNote {
                        id: note.id.clone(),
                        revision: 1,
                    })
                    .unwrap();
            }
            expected.insert(note.id, (body, deleted));
        }
        for include_deleted in [false, true] {
            export_all_zip(store.conn(), &zip, include_deleted).unwrap();
            let bytes = fs::read(&zip).unwrap();
            let mut entries = stored_entries(&bytes);
            let manifest: Value =
                serde_json::from_slice(entries.remove("manifest.json").unwrap()).unwrap();
            let mut wanted: BTreeMap<_, _> = expected
                .iter()
                .filter(|(_, (_, deleted))| include_deleted || !deleted)
                .collect();
            let mut names = std::collections::HashSet::new();
            for note in array(&manifest["notes"]) {
                let (body, deleted) = wanted.remove(&string(&note["id"])).unwrap();
                let name = note["filename"].as_str().unwrap();
                assert!(names.insert(name.to_lowercase()));
                assert_eq!(name.starts_with("trash/"), *deleted);
                let filename = name.strip_prefix("trash/").unwrap_or(name);
                assert!(!filename.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']));
                assert!(filename.ends_with(".md"));
                let title = body
                    .lines()
                    .next()
                    .unwrap()
                    .trim()
                    .chars()
                    .take(80)
                    .collect::<String>();
                assert_eq!(note["title"], title);
                if matches!(
                    title.split('.').next().unwrap().to_uppercase().as_str(),
                    "CON" | "COM0" | "LPT9" | "NUL"
                ) {
                    assert!(filename.starts_with('_'), "{filename}");
                }
                assert_eq!(note["revision"], 1);
                assert_eq!(!note["deleted_at"].is_null(), *deleted);
                assert_eq!(entries.remove(name).unwrap(), body.as_bytes());
            }
            assert!(wanted.is_empty() && entries.is_empty());
        }
    }
    eprintln!("56 titles, 8 ZIP roundtrips in {:?}", started.elapsed());
}

fn coordinate(rng: &mut Rng) -> i32 {
    match rng.pick(8) {
        0 => i32::MIN,
        1 => i32::MAX,
        _ => rng.pick(12001) as i32 - 6000,
    }
}

fn dimension(rng: &mut Rng) -> f64 {
    match rng.pick(10) {
        0 => f64::NAN,
        1 => f64::INFINITY,
        2 => -1.0,
        3 => 0.0,
        4 => f64::MAX,
        _ => rng.pick(8000) as f64 / 2.0,
    }
}

fn pixels(rng: &mut Rng) -> u32 {
    match rng.pick(9) {
        0 => 0,
        1 => 1,
        2 => u32::MAX,
        _ => rng.pick(8000) as u32 + 1,
    }
}

#[test]
fn fitted_window_is_finite_and_inside_a_valid_work_area() {
    let started = Instant::now();
    let mut rng = Rng(GEOMETRY_SEED);
    let mut with_valid = 0;
    for case in 0..5000 {
        let window = Geometry {
            x: coordinate(&mut rng),
            y: coordinate(&mut rng),
            width: dimension(&mut rng),
            height: dimension(&mut rng),
        };
        let monitors: Vec<_> = (0..rng.pick(7))
            .map(|_| {
                let (width, height) = if rng.pick(10) == 0 {
                    (0, 0)
                } else {
                    (pixels(&mut rng), pixels(&mut rng))
                };
                WorkArea {
                    x: coordinate(&mut rng),
                    y: coordinate(&mut rng),
                    width,
                    height,
                    scale: match rng.pick(12) {
                        0 => f64::NAN,
                        1 => f64::INFINITY,
                        2 => 0.0,
                        3 => -1.0,
                        _ => 0.5 + rng.pick(3501) as f64 / 1000.0,
                    },
                }
            })
            .collect();
        let g = fit(&window, &monitors);
        let context = || {
            format!("seed={GEOMETRY_SEED:#x} case={case} input={window:?} screens={monitors:?} output={g:?}")
        };
        assert!(
            g.width.is_finite() && g.height.is_finite() && g.width > 0.0 && g.height > 0.0,
            "{}",
            context()
        );
        let mut valid = monitors
            .iter()
            .filter(|m| m.width > 0 && m.height > 0 && m.scale.is_finite() && m.scale > 0.0)
            .peekable();
        if valid.peek().is_some() {
            with_valid += 1;
            // Compare pixel extents relative to the origin, avoiding i32 overflow.
            // Allow only roundoff in logical-to-physical conversion (well below 1 px).
            let inside = valid.any(|m| {
                let axis = |pos, origin, pixels: u32, logical| {
                    let offset = i64::from(pos) - i64::from(origin);
                    let limit = f64::from(pixels) * (1.0 + 2.0 * f64::EPSILON);
                    offset >= 0 && offset as f64 + logical * m.scale <= limit
                };
                axis(g.x, m.x, m.width, g.width) && axis(g.y, m.y, m.height, g.height)
            });
            assert!(inside, "{}", context());
        }
    }
    assert!((1..5000).contains(&with_valid));
    eprintln!(
        "5000 geometry cases ({with_valid} with valid screens) in {:?}",
        started.elapsed()
    );
}
