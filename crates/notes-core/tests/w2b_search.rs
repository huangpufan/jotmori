use notes_core::search::*;
use notes_core::Store;
use rusqlite::{params, Connection};
use std::{
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn database() -> (TempDir, Connection, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("notes.db");
    drop(Store::open(&path).unwrap());
    let write = Connection::open(&path).unwrap();
    let read = Store::open_readonly(&path).unwrap();
    (dir, write, read)
}

fn note(db: &Connection, id: &str, text: &str, time: i64, star: bool, deleted: Option<i64>) {
    db.execute("INSERT INTO notes(id,content,updated_at,revision,starred,deleted_at) VALUES (?1,?2,?3,17,?4,?5)",params![id,text,time,star,deleted]).unwrap();
}
fn params(query: &str) -> SearchParams {
    SearchParams {
        query: query.into(),
        ..Default::default()
    }
}
fn slice(text: &str, start: usize, end: usize) -> String {
    String::from_utf16(&text.encode_utf16().collect::<Vec<_>>()[start..end]).unwrap()
}

#[test]
fn tags_respect_source_context_and_code_delimiters() {
    let source = "# 工作\n## 标题\n#工作 （#Été） #todo-1 #proj/q2 #ÉTÉ #年度_2\n\
        mail#no https://host/page#no https://host/(#no) [link](#no) ` #inline `\n\
        `` multi `\n #no `` #yes\n\
        ````md\n#no\n```\n#no\n````\n~~~rust\n#no\n~~~~\n#最后";
    assert_eq!(
        extract_tags(source),
        ["工作", "Été", "todo-1", "proj/q2", "年度_2", "yes", "最后"]
    );
    assert_eq!(extract_tags("unmatched ` #real\n\n~~~\n#hidden"), ["real"]);
}

#[test]
fn display_is_bounded_and_preserves_prose() {
    assert_eq!(
        display_title_and_preview("[ref] and [a [b]](/path(a))").0,
        "[ref] and a [b]"
    );
    let (title, preview) = display_title_and_preview("## **发票** [清单](https://site/a(b))\n> - [x] *付清* ~~旧~~\n- [ ] `x_y * z`\n- snake_case 2 * 3");
    assert_eq!(title, "发票 清单");
    assert_eq!(preview, "付清 旧 x_y * z snake_case 2 * 3");
    let (title, preview) =
        display_title_and_preview(&format!("# {}\n{}", "📝".repeat(100), "税".repeat(101)));
    assert_eq!(title.chars().count(), 80);
    assert_eq!(preview.chars().count(), 100);
    assert_eq!(display_title_and_preview(""), ("未命名".into(), "".into()));
}

#[test]
fn exact_search_coordinates_filters_order_and_limit() {
    let (_dir, write, read) = database();
    let text = format!(
        "# **摘要**\n{}📝税 发票 C++ v0.2.0 -> 中文MiX ÉCOLE İx Kit #Work {}",
        "甲".repeat(50),
        "尾".repeat(60)
    );
    note(&write, "first", &text, 1, true, None);
    note(&write, "b", &text, 9, false, None);
    note(&write, "a", "📝 税 #work #home", 9, false, None);
    note(&write, "x", "税 #trash", 12, true, Some(13));
    for (query, expected) in [
        ("税", "税"),
        ("发票", "发票"),
        ("c++", "C++"),
        ("V0.2.0", "v0.2.0"),
        ("->", "->"),
        ("中文mix", "中文MiX"),
        ("📝", "📝"),
        ("école", "ÉCOLE"),
        ("i\u{307}x", "İx"),
        ("kit", "Kit"),
    ] {
        let hits = search_notes(&read, &params(query)).unwrap();
        let h = &hits[0];
        assert_eq!(h.id, "first");
        assert_eq!(h.revision, 17);
        assert!(h.starred);
        assert_eq!(h.tags, ["Work"]);
        assert_eq!(h.display_title, "摘要");
        assert_eq!(
            slice(&text, h.match_start_utf16, h.match_end_utf16),
            expected
        );
        assert_eq!(
            slice(&h.snippet, h.snippet_match_start, h.snippet_match_end),
            expected
        );
        assert!(h.snippet.starts_with('…') && h.snippet.ends_with('…'));
    }
    let ids = |params| {
        search_notes(&read, &params)
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(params("税")), ["first", "a", "b"]);
    assert_eq!(
        ids(SearchParams {
            limit: Some(2),
            tag: Some("#WORK".into()),
            ..params("税")
        }),
        ["first", "a"]
    );
    assert_eq!(
        ids(SearchParams {
            starred_only: true,
            ..params("")
        }),
        ["first"]
    );
    assert_eq!(
        ids(SearchParams {
            tag: Some("home".into()),
            ..params("税")
        }),
        ["a"]
    );
    assert_eq!(
        ids(SearchParams {
            deleted: true,
            ..params("税")
        }),
        ["x"]
    );
    assert!(ids(SearchParams {
        limit: Some(0),
        ..params("")
    })
    .is_empty());
    let tags = list_tags(&read).unwrap();
    assert_eq!(
        tags.iter()
            .map(|s| (s.tag.as_str(), s.count))
            .collect::<Vec<_>>(),
        [("work", 3), ("home", 1)]
    );
}

#[test]
fn history_reports_adjacent_snapshots_current_trash_and_cancellation() {
    let (_dir, write, read) = database();
    for (id, body, deleted) in [
        ("gone", "# **摘要**\n现稿", None),
        ("current", "发票", None),
        ("tail", "现稿", None),
        ("trash", "发票", Some(110)),
        ("nomatch", "发票", None),
    ] {
        note(&write, id, body, 100, false, deleted);
    }
    let source = format!("{}📝发票 {}", "甲".repeat(45), "尾".repeat(45));
    for (id, n, t, reason, content) in [
        ("gone", 1, 10, "create", "发票"),
        ("gone", 2, 20, "idle", &source),
        ("gone", 3, 30, "interval", "现稿"),
        ("gone", 4, 40, "hide", "续写"),
        ("current", 5, 99, "idle", "发票"),
        ("tail", 6, 60, "hide", "发票"),
        ("trash", 7, 70, "delete", "发票"),
        ("nomatch", 8, 80, "create", "别的"),
    ] {
        write
            .execute(
                "INSERT INTO versions(note_id,id,created_at,reason,content) VALUES(?1,?2,?3,?4,?5)",
                params![id, n, t, reason, content],
            )
            .unwrap();
    }
    let found = search_history(&read, "发票", 10, None).unwrap();
    assert_eq!(found.scanned_versions, 8);
    assert!(!found.cancelled);
    assert_eq!(
        found
            .hits
            .iter()
            .map(|h| h.note_id.as_str())
            .collect::<Vec<_>>(),
        ["trash", "tail", "gone", "current"]
    );
    let h = &found.hits[2];
    assert_eq!(
        (h.version_id, h.disappeared_before_version_id),
        (2, Some(3))
    );
    assert_eq!((h.version_created_at, h.disappeared_at), (20, Some(30)));
    assert_eq!(h.note_title, "摘要");
    assert_eq!(
        (h.version_reason.as_str(), h.disappeared_reason.as_deref()),
        ("idle", Some("interval"))
    );
    assert_eq!(h.matched_text, "发票");
    assert_eq!(
        slice(&source, h.match_start_utf16, h.match_end_utf16),
        h.matched_text
    );
    assert_eq!(
        slice(&h.snippet, h.snippet_match_start, h.snippet_match_end),
        h.matched_text
    );
    assert!(h.snippet.starts_with('…') && h.snippet.ends_with('…'));
    let tail = &found.hits[1];
    assert_eq!(
        (
            tail.disappeared_before_version_id,
            tail.disappeared_at,
            tail.disappeared_reason.as_deref()
        ),
        (None, Some(100), Some("current"))
    );
    assert!(found.hits[0].note_deleted);
    assert_eq!(found.hits[0].disappeared_at, Some(110));
    assert!(found.hits[3].still_in_current);
    assert!(found.hits[3].disappeared_at.is_none());
    assert_eq!(
        search_history(&read, "发票", 1, None).unwrap().hits[0].note_id,
        "trash"
    );
    let cancelled = search_history(&read, "发票", 20, Some(&AtomicBool::new(true))).unwrap();
    assert!(cancelled.cancelled && cancelled.hits.is_empty() && cancelled.scanned_versions == 0);
    // A reappearance starts a new interval, even when timestamps tie or go backwards.
    write.execute("INSERT INTO versions(note_id,id,created_at,reason,content) VALUES ('gone',9,5,'idle','发票'),('gone',10,5,'hide','新稿')",[]).unwrap();
    let again = search_history(&read, "发票", 10, None).unwrap();
    let h = again.hits.iter().find(|h| h.note_id == "gone").unwrap();
    assert_eq!(
        (h.version_id, h.disappeared_before_version_id),
        (9, Some(10))
    );
}

#[test]
fn sql_prefilter_agrees_with_a_folded_source_oracle() {
    let (_dir, write, read) = database();
    let texts = [
        "📝İstanbul ÉCOLE C++",
        "ΟΣ Kit Version V0.2.0",
        "A\0B 甲🧾税",
        "i\u{307}stanbul éCole",
        "straße 税 -> 发票",
        "xyXyXY",
        "点.百分%_[字]",
    ];
    for (index, text) in texts.iter().enumerate() {
        note(&write, &index.to_string(), text, 0, false, None);
    }
    let folded = |s: &str| s.to_lowercase().replace('ς', "σ");
    for query in [
        "i",
        "İ",
        "\u{307}s",
        "kit",
        "K",
        "οσ",
        "ς",
        "écol",
        "C++",
        "++",
        "税",
        "📝i",
        "🧾",
        "->",
        "V0.2.0",
        "xyXY",
        "A\0b",
        "%_",
        "[字]",
        "STRASSE",
        "不存在",
        "税 ",
    ] {
        let q = folded(query);
        let expected: Vec<_> = texts
            .iter()
            .enumerate()
            .filter_map(|(id, text)| {
                let source = folded(text);
                let begin = source.find(&q)?;
                let end = begin + q.len();
                // Independent oracle: annotate every folded byte with its original scalar.
                let mut source_units = 0;
                let mut map = Vec::new();
                for c in text.chars() {
                    let next = source_units + c.len_utf16();
                    map.extend(std::iter::repeat_n(
                        (source_units, next),
                        folded(&c.to_string()).len(),
                    ));
                    source_units = next;
                }
                Some((id.to_string(), map[begin].0, map[end - 1].1))
            })
            .collect();
        let got: Vec<_> = search_notes(&read, &params(query))
            .unwrap()
            .into_iter()
            .map(|h| (h.id, h.match_start_utf16, h.match_end_utf16))
            .collect();
        assert_eq!(got, expected, "query {query:?}");
    }
}

#[test]
fn title_limit_fetches_only_winners_from_the_ranking_snapshot() {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let (_dir, write, mut read) = database();
    for (id, title) in [("c", "K"), ("b", "K"), ("a", "K"), ("d", "k"), ("z", "Z")] {
        note(&write, id, &format!("{title}\n🙂 #before"), 1, false, None);
    }
    let fetches = Arc::new(AtomicUsize::new(0));
    let count = fetches.clone();
    read.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, sql) = event {
                if sql.contains("FROM notes WHERE id=?1")
                    && count.fetch_add(1, Ordering::Relaxed) == 0
                {
                    write
                        .execute("UPDATE notes SET content='after', revision=18", [])
                        .unwrap();
                }
            }
        }),
    )
    .unwrap();
    let hits = search_notes(
        &read,
        &SearchParams {
            sort_by_title: true,
            limit: Some(2),
            ..params("before")
        },
    )
    .unwrap();
    assert_eq!(fetches.load(Ordering::Relaxed), 2);
    assert_eq!(
        hits.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
        ["a", "b"]
    );
    for hit in hits {
        assert_eq!(
            (hit.revision, hit.tags, hit.match_start_utf16),
            (17, vec!["before".to_string()], 6)
        );
    }
}

#[test]
fn history_cancels_during_one_notes_timeline_without_publishing_a_partial_interval() {
    use rusqlite::trace::TraceEventCodes;
    use std::sync::{atomic::Ordering, Arc};
    let (_dir, write, mut read) = database();
    note(&write, "a", "现稿", 1, false, None);
    write.execute_batch("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20)
        INSERT INTO versions(note_id, content, reason, created_at) SELECT 'a',CASE WHEN i=1 THEN '发票' ELSE 'later' END,'idle',i FROM n").unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let interrupt = Arc::clone(&cancel);
    let mut rows = 0;
    // Count only timeline rows. Statement setup and detail reads are immaterial.
    read.trace_v2(
        TraceEventCodes::SQLITE_TRACE_ROW,
        Some(move |event: rusqlite::trace::TraceEvent<'_>| {
            if let rusqlite::trace::TraceEvent::Row(stmt) = event {
                if stmt
                    .sql()
                    .contains("FROM versions WHERE note_id=?1 ORDER BY")
                {
                    rows += 1;
                    if rows == 8 {
                        interrupt.store(true, Ordering::Relaxed);
                    }
                }
            }
        }),
    )
    .unwrap();
    // Nineteen consecutive matching versions; only the newest should be visited.
    let newest = search_history(&read, "later", 20, Some(&cancel)).unwrap();
    assert!(!newest.cancelled);
    assert_eq!(newest.hits[0].version_id, 20);
    let found = search_history(&read, "发票", 20, Some(&cancel)).unwrap();
    assert!(found.cancelled);
    assert!((1..20).contains(&found.scanned_versions));
    assert!(found.hits.is_empty());
}

#[test]
fn top_twenty_latency_on_ten_thousand_wal_notes() {
    let (_dir, mut db, read) = database();
    let tx = db.transaction().unwrap();
    let mut insert = tx
        .prepare("INSERT INTO notes(id,content,updated_at) VALUES(?1,?2,?3)")
        .unwrap();
    for i in 0..10000 {
        let rare = if i % 500 == 0 { "C++ 发票" } else { "" };
        let content = format!(
            "### 会议 {i}\n{} #工作 {rare}",
            "Mixed project notes 📝 记录待办。 ".repeat(4)
        );
        insert.execute(params![i.to_string(), content, i]).unwrap();
    }
    drop(insert);
    tx.commit().unwrap();
    let relax = std::env::var_os("CI").is_none()
        && std::env::var("JOTMORI_RELAX_PERF").as_deref() == Ok("1");
    let limit = Duration::from_millis(if relax { 200 } else { 50 });
    for (query, step, newest) in [("记录", 1, 9999), ("发票", 500, 9500), ("c++", 500, 9500)] {
        let p = SearchParams {
            limit: Some(20),
            ..params(query)
        };
        let expected: Vec<_> = (0..20).map(|n| (newest - n * step).to_string()).collect();
        let measure = || {
            let start = Instant::now();
            let hits = search_notes(&read, &p).unwrap();
            let elapsed = start.elapsed();
            assert_eq!(hits.into_iter().map(|h| h.id).collect::<Vec<_>>(), expected);
            elapsed
        };
        measure();
        let mut samples: Vec<_> = (0..40).map(|_| measure()).collect();
        samples.sort_unstable();
        let p95 = samples[37];
        eprintln!(
            "10000 notes, top 20, warm WAL, query={query}, n=40, p50={:?}, p95={p95:?}",
            samples[19]
        );
        assert!(p95 <= limit, "{query} p95 {p95:?}");
    }
}
