use notes_core::{Note, Request, Store};
use serde_json::{from_value, json};
use tempfile::{tempdir, TempDir};

fn database() -> (TempDir, Store) {
    let dir = tempdir().unwrap();
    let store = Store::open(&dir.path().join("notes.db")).unwrap();
    (dir, store)
}

fn append(store: &mut Store, text: &str, created: bool) -> Note {
    let result = store.append_scratchpad(text).unwrap();
    assert_eq!(result["created"], created);
    let note: Note = from_value(result["note"].clone()).unwrap();
    assert_eq!(store.get(&note.id).unwrap(), note);
    note
}

#[test]
fn json_dispatch_creates_scratchpad_without_switching_active_note() {
    let (_dir, mut store) = database();
    let active = store.create().unwrap();
    let request = from_value(json!({"type":"append_scratchpad","text":"  文🙂  "})).unwrap();
    let result = store.dispatch(request).unwrap();
    let note: Note = from_value(result["note"].clone()).unwrap();
    assert_eq!(result["created"], true);
    assert_eq!(note.content, "文🙂");
    assert_eq!((note.selection_start, note.selection_end), (3, 3));
    let settings = store.settings().unwrap();
    assert_eq!(settings.scratchpad_id, note.id);
    assert_eq!(settings.active_id, active.id);
}

#[test]
fn append_preserves_existing_bytes_and_only_normalizes_excerpt_crlf() {
    let (_dir, mut store) = database();
    let mut note = append(&mut store, "seed", true);
    for (existing, separator) in [
        ("🙂  ", "\n\n"),
        ("🙂  \n", "\n"),
        ("🙂  \r\n", "\n"),
        ("🙂  \n\n", ""),
        ("🙂  \n\r\n", ""),
        ("🙂  \r\n\r\n", ""),
        ("🙂  \n\n\n", ""),
    ] {
        store
            .save(&note.id, existing, note.revision + 1, 1, 2)
            .unwrap();
        let previous = note;
        note = append(&mut store, " \t中\r\n  文\r末 ", false);
        assert_eq!(note.content, format!("{existing}{separator}中\n  文\r末"));
        assert_eq!(note.id, previous.id);
        assert_eq!(note.revision, previous.revision + 2);
        assert_eq!((note.selection_start, note.selection_end), (1, 2));
    }
}

#[test]
fn whitespace_note_is_preserved_and_stored_selection_is_clamped_in_utf16() {
    let (_dir, mut store) = database();
    let note = append(&mut store, "first", true);
    store
        .save(&note.id, "  \r\n\r\n", note.revision + 1, 0, 6)
        .unwrap();
    store
        .conn()
        .execute(
            "UPDATE notes SET selection_start=-10, selection_end=100",
            [],
        )
        .unwrap();
    let note = append(&mut store, "🙂", false);
    assert_eq!(note.content, "  \r\n\r\n🙂");
    assert_eq!((note.selection_start, note.selection_end), (0, 8));
}

#[test]
fn blank_excerpt_changes_neither_note_nor_history() {
    let (_dir, mut store) = database();
    for initialized in [false, true] {
        if initialized {
            append(&mut store, "first", true);
        }
        let changes = store.conn().total_changes();
        assert!(store.append_scratchpad("\t\u{3000}\r\n ").is_err());
        assert_eq!(store.conn().total_changes(), changes);
    }
}

#[test]
fn deleted_and_missing_scratchpad_ids_get_new_notes() {
    let (_dir, mut store) = database();
    let first = append(&mut store, "archived", true);
    store
        .dispatch(Request::TrashNote {
            id: first.id.clone(),
            revision: first.revision,
        })
        .unwrap();
    let next = append(&mut store, "new", true);
    assert_ne!(first.id, next.id);
    assert_eq!(store.get(&first.id).unwrap().content, "archived");
    assert_eq!(store.settings().unwrap().scratchpad_id, next.id);
    store.set_setting("scratchpad_id", "missing").unwrap();
    let replacement = append(&mut store, "another", true);
    assert_eq!(store.settings().unwrap().scratchpad_id, replacement.id);
}

#[test]
fn capture_snapshot_and_revision_protect_committed_edits() {
    let (_dir, mut store) = database();
    let first = append(&mut store, "first", true);
    store
        .save(&first.id, "edited", first.revision + 1, 2, 3)
        .unwrap();
    let captured = append(&mut store, "clip", false);
    assert_eq!(captured.revision, first.revision + 2);
    assert_eq!(captured.content, "edited\n\nclip");
    assert!(store
        .save(&first.id, "racing edit", captured.revision, 0, 0)
        .is_err());
    let stale = store
        .save(&first.id, "older", first.revision, 0, 0)
        .unwrap();
    assert_eq!(stale["committed"], false);
    assert_eq!(store.get(&first.id).unwrap(), captured);
    let snapshot: (String, String) = store
        .conn()
        .query_row(
            "SELECT content, reason FROM versions WHERE note_id=?1 ORDER BY id DESC LIMIT 1",
            [&first.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(snapshot, (captured.content, "capture".into()));
}

#[test]
fn failed_snapshot_rolls_back_new_identity_and_existing_note_update() {
    let (_dir, mut store) = database();
    for initialized in [false, true] {
        let before = initialized.then(|| append(&mut store, "seed", true));
        store
            .conn()
            .execute_batch(
                "CREATE TRIGGER reject_capture BEFORE INSERT ON versions WHEN NEW.reason='capture'
                 BEGIN SELECT RAISE(ABORT,'snapshot failed'); END;",
            )
            .unwrap();
        assert!(store
            .append_scratchpad("clip")
            .unwrap_err()
            .contains("snapshot failed"));
        if let Some(note) = before {
            assert_eq!(store.get(&note.id).unwrap(), note);
        } else {
            assert!(store.list("", false).unwrap().is_empty());
            assert!(store.setting("scratchpad_id").unwrap().is_none());
        }
        store
            .conn()
            .execute_batch("DROP TRIGGER reject_capture")
            .unwrap();
    }
}

#[test]
fn simultaneous_first_captures_serialize_to_one_note_and_two_snapshots() {
    use std::sync::Barrier;
    let (_dir, mut first) = database();
    let mut second = Store::open(first.path()).unwrap();
    let barrier = Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            barrier.wait();
            second.append_scratchpad("one").unwrap()
        });
        barrier.wait();
        let other = first.append_scratchpad("two").unwrap();
        [worker.join().unwrap(), other]
    });
    assert_eq!(results[0]["note"]["id"], results[1]["note"]["id"]);
    let final_note = results.iter().find(|r| r["created"] == false).unwrap();
    let note = first
        .get(final_note["note"]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(note.revision, 2);
    assert!(matches!(note.content.as_str(), "one\n\ntwo" | "two\n\none"));
    let count: i64 = first
        .conn()
        .query_row(
            "SELECT count(*) FROM versions WHERE reason='capture' AND note_id=?1",
            [&note.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
}
