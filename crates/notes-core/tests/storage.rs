use notes_core::{Database, Geometry, Request, Store};
use rusqlite::Connection;
use serde_json::{json, Value};
use tempfile::tempdir;
fn request(store: &mut Store, value: Value) -> Value {
    store
        .dispatch(serde_json::from_value(value).unwrap())
        .unwrap()
}
fn snap(store: &mut Store, id: &str, revision: i64) -> Value {
    request(
        store,
        json!({"type":"snapshot","id":id,"revision":revision,"reason":"history"}),
    )
}

#[test]
fn saved_body_cursor_and_settings_survive_reopening() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut store = Store::open(&path).unwrap();
    let boot = request(&mut store, json!({"type":"bootstrap"}));
    let id = boot["active"]["id"].as_str().unwrap();
    assert_eq!(boot["notes"][0]["title"], "未命名");
    assert_eq!(boot["settings"]["autostart"], false);
    store.save(id, "明天的想法\n中文粘贴 📝", 1, 3, 5).unwrap();
    snap(&mut store, id, 1);
    store.set_setting("theme", "dark").unwrap();
    store.set_setting("shortcut", "Ctrl+Shift+J").unwrap();
    store.set_setting("pinned", "true").unwrap();
    store.set_setting("autostart", "true").unwrap();
    store
        .set_geometry(&Geometry {
            x: -1700,
            y: 50,
            width: 440.0,
            height: 560.0,
        })
        .unwrap();
    drop(store);
    let mut reopened = Store::open(&path).unwrap();
    let boot = request(&mut reopened, json!({"type":"bootstrap"}));
    assert_eq!(boot["active"]["content"], "明天的想法\n中文粘贴 📝");
    assert_eq!(boot["active"]["selection_start"], 3);
    assert_eq!(boot["active"]["selection_end"], 5);
    assert_eq!(boot["settings"]["theme"], "dark");
    assert_eq!(boot["settings"]["pinned"], true);
    assert_eq!(boot["settings"]["autostart"], true);
    assert_eq!(boot["settings"]["shortcut"], "Ctrl+Shift+J");
    assert_eq!(reopened.geometry().unwrap().unwrap().x, -1700);
    assert_eq!(
        request(&mut reopened, json!({"type":"list_versions","id":id}))
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn stale_or_conflicting_revisions_cannot_replace_new_text() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(&dir.path().join("notes.db")).unwrap();
    let n = s.create().unwrap();
    assert_eq!(s.save(&n.id, "最新", 20, 2, 2).unwrap()["committed"], true);
    for rev in (1..20).rev() {
        assert_eq!(
            s.save(&n.id, "过期", rev, 0, 0).unwrap()["committed"],
            false
        );
    }
    assert!(s.save(&n.id, "冲突", 20, 0, 0).is_err());
    assert_eq!(s.save(&n.id, "最新", 20, 0, 0).unwrap()["committed"], true);
    request(
        &mut s,
        json!({"type":"save_selection","id":n.id,"revision":1,"selection_start":0,"selection_end":0}),
    );
    assert_eq!(s.get(&n.id).unwrap().content, "最新");
    assert_eq!(s.get(&n.id).unwrap().selection_start, 2);
}
#[test]
fn real_sqlite_failure_does_not_acknowledge_or_change_saved_body() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut s = Store::open(&path).unwrap();
    let n = s.create().unwrap();
    s.save(&n.id, "已提交", 1, 3, 3).unwrap();
    let injector = Connection::open(&path).unwrap();
    injector.execute_batch("CREATE TRIGGER fail_writes BEFORE UPDATE OF content ON notes BEGIN SELECT RAISE(FAIL,'injected disk failure'); END;").unwrap();
    assert!(s.save(&n.id, "留在编辑器的文字", 2, 8, 8).is_err());
    assert_eq!(s.get(&n.id).unwrap().content, "已提交");
    assert_eq!(s.get(&n.id).unwrap().revision, 1);
    injector.execute_batch("DROP TRIGGER fail_writes;").unwrap();
    assert_eq!(
        s.save(&n.id, "留在编辑器的文字", 2, 8, 8).unwrap()["committed"],
        true
    );
    drop(s);
    let s = Store::open(&path).unwrap();
    assert_eq!(s.get(&n.id).unwrap().content, "留在编辑器的文字");
}
#[test]
fn bounded_history_deduplicates_and_restore_preserves_current_body_atomically() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut s = Store::open(&path).unwrap();
    let n = s.create().unwrap();
    for i in 1..=210 {
        s.save(&n.id, &format!("版本 {i}"), i, 0, 0).unwrap();
        assert_eq!(snap(&mut s, &n.id, i)["inserted"], true);
        assert_eq!(snap(&mut s, &n.id, i)["inserted"], false);
    }
    let versions = request(&mut s, json!({"type":"list_versions","id":n.id}));
    let versions = versions.as_array().unwrap();
    assert_eq!(versions.len(), 200);
    assert_eq!(versions.last().unwrap()["content"], "版本 11");
    let old = versions[100]["id"].as_i64().unwrap();
    s.save(&n.id, "尚未生成快照的当前正文", 211, 0, 0).unwrap();
    let restored = request(
        &mut s,
        json!({"type":"restore_version","id":n.id,"version_id":old,"expected_revision":211}),
    );
    assert_eq!(restored["revision"], 212);
    assert_eq!(restored["content"], "版本 110");
    let versions = request(&mut s, json!({"type":"list_versions","id":n.id}));
    assert_eq!(versions[1]["content"], "尚未生成快照的当前正文");
    let injector = Connection::open(&path).unwrap();
    injector.execute_batch("CREATE TRIGGER fail_snapshot BEFORE INSERT ON versions BEGIN SELECT RAISE(FAIL,'snapshot failed'); END;").unwrap();
    let result = s.dispatch(Request::RestoreVersion {
        id: n.id.clone(),
        version_id: old + 1,
        expected_revision: 212,
    });
    assert!(result.is_err());
    assert_eq!(s.get(&n.id).unwrap().content, "版本 110");
    assert_eq!(s.get(&n.id).unwrap().revision, 212);
}
#[test]
fn trash_preserves_content_and_versions_and_rejects_late_saves() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(&dir.path().join("notes.db")).unwrap();
    let n = s.create().unwrap();
    s.save(&n.id, "保留我\n可以搜索的正文", 1, 3, 3).unwrap();
    request(&mut s, json!({"type":"set_active","id":n.id}));
    assert_eq!(s.list("搜索", false).unwrap().len(), 1);
    request(&mut s, json!({"type":"trash_note","id":n.id,"revision":1}));
    assert_eq!(s.list("", false).unwrap().len(), 1);
    assert_eq!(s.list("", true).unwrap().len(), 1);
    assert!(s.save(&n.id, "旧队列", 2, 0, 0).is_err());
    let boot = request(&mut s, json!({"type":"bootstrap"}));
    assert_ne!(boot["active"]["id"], n.id);
    request(&mut s, json!({"type":"restore_note","id":n.id}));
    assert_eq!(s.get(&n.id).unwrap().content, "保留我\n可以搜索的正文");
    assert!(s.get(&n.id).unwrap().deleted_at.is_none());
    assert_eq!(
        request(&mut s, json!({"type":"list_versions","id":n.id}))
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn worker_serializes_concurrent_requests_and_recovers_from_initial_open_failure() {
    let dir = tempdir().unwrap();
    let blocking = dir.path().join("folder");
    std::fs::write(&blocking, "not a folder").unwrap();
    let db = Database::new(blocking.join("notes.db"));
    assert!(futures_executor::block_on(db.request(Request::Bootstrap {
        include_notes: None
    }))
    .is_err());
    std::fs::remove_file(&blocking).unwrap();
    let boot = futures_executor::block_on(db.request(Request::Bootstrap {
        include_notes: None,
    }))
    .unwrap();
    let id = boot["active"]["id"].as_str().unwrap().to_string();
    let jobs: Vec<_> = (1..=50)
        .rev()
        .map(|revision| {
            let db = db.clone();
            let id = id.clone();
            std::thread::spawn(move || {
                futures_executor::block_on(db.request(Request::SaveNote {
                    id,
                    content: format!("编辑 {revision}"),
                    revision,
                    selection_start: 0,
                    selection_end: 0,
                    base_revision: None,
                    writer_id: None,
                }))
                .unwrap()
            })
        })
        .collect();
    for job in jobs {
        job.join().unwrap();
    }
    let note = futures_executor::block_on(db.request(Request::GetNote { id })).unwrap();
    assert_eq!(note["content"], "编辑 50");
    assert_eq!(note["revision"], 50);
}
#[test]
fn killing_process_after_commit_recovers_body_without_graceful_shutdown() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let dir = tempdir().unwrap();
    let path = dir.path().join("crash.db");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "crash_writer_helper", "--nocapture"])
        .env("SUISHOUJI_CRASH_TEST_DB", &path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let reader = BufReader::new(child.stdout.take().unwrap());
    let mut committed = false;
    for line in reader.lines() {
        if line.unwrap().contains("COMMITTED") {
            committed = true;
            break;
        }
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(committed);
    let mut s = Store::open(&path).unwrap();
    let boot = request(&mut s, json!({"type":"bootstrap"}));
    assert_eq!(boot["active"]["content"], "异常终止前成功提交的正文");
}
#[test]
#[ignore = "only launched by the crash recovery test"]
fn crash_writer_helper() {
    let path = std::env::var("SUISHOUJI_CRASH_TEST_DB").unwrap();
    let mut s = Store::open(std::path::Path::new(&path)).unwrap();
    let n = s.create().unwrap();
    s.save(&n.id, "异常终止前成功提交的正文", 1, 0, 0).unwrap();
    println!("COMMITTED");
    use std::io::Write;
    std::io::stdout().flush().unwrap();
    std::thread::park();
}
#[test]
fn geometry_fits_disconnected_monitors_negative_coordinates_and_dpi_changes() {
    use notes_core::geometry::{fit, WorkArea};
    let primary = WorkArea {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
        scale: 1.25,
    };
    let second = WorkArea {
        x: -2560,
        y: -200,
        width: 2560,
        height: 1400,
        scale: 1.5,
    };
    let g = Geometry {
        x: -1800,
        y: 80,
        width: 440.0,
        height: 560.0,
    };
    assert_eq!(fit(&g, &[primary, second]).x, -1800);
    let unplugged = fit(&g, &[primary]);
    assert_eq!(unplugged.x, 0);
    assert_eq!(unplugged.width, 440.0);
    let large = fit(
        &Geometry {
            x: 1800,
            y: 1000,
            width: 2000.0,
            height: 2000.0,
        },
        &[primary],
    );
    assert!(large.x >= 0 && large.y >= 0);
    assert!(large.width * 1.25 <= 1920.0);
    assert!(large.height * 1.25 <= 1040.0);
}

#[test]
fn deleting_last_note_rolls_back_when_its_replacement_cannot_be_created() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut s = Store::open(&path).unwrap();
    let n = s.create().unwrap();
    s.save(&n.id, "最后一篇不能悄悄消失", 1, 0, 0).unwrap();
    let injector = Connection::open(&path).unwrap();
    injector.execute_batch("CREATE TRIGGER fail_new_note BEFORE INSERT ON notes BEGIN SELECT RAISE(FAIL,'replacement failed'); END;").unwrap();
    let result = s.dispatch(Request::TrashNote {
        id: n.id.clone(),
        revision: 1,
    });
    assert!(result.is_err());
    assert!(s.get(&n.id).unwrap().deleted_at.is_none());
    assert_eq!(s.get(&n.id).unwrap().content, "最后一篇不能悄悄消失");
}

#[test]
fn deleting_another_note_preserves_active_note_and_can_be_restored() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("notes.db");
    let mut s = Store::open(&path).unwrap();
    let active = s.create().unwrap();
    s.save(&active.id, "正在编辑", 1, 2, 2).unwrap();
    let other = s.create().unwrap();
    s.save(&other.id, "待删除", 1, 0, 0).unwrap();
    let recent = s.create().unwrap();
    s.save(&recent.id, "最近修改但未打开", 1, 0, 0).unwrap();
    request(&mut s, json!({"type":"set_active","id":active.id}));
    let next = request(
        &mut s,
        json!({"type":"trash_note","id":other.id,"revision":1}),
    );
    assert_eq!(next["id"], active.id);
    drop(s);
    let mut s = Store::open(&path).unwrap();
    assert_eq!(
        request(&mut s, json!({"type":"bootstrap"}))["active"]["id"],
        active.id
    );
    assert_eq!(s.get(&active.id).unwrap().content, "正在编辑");
    assert!(s.get(&other.id).unwrap().deleted_at.is_some());
    let restored = request(&mut s, json!({"type":"restore_note","id":other.id}));
    assert_eq!(restored["content"], "待删除");
}
