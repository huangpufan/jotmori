use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, String>;
pub(super) fn db_error(e: rusqlite::Error) -> String {
    format!("本地存储失败：{e}")
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Note {
    pub id: String,
    pub content: String,
    pub revision: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub selection_start: i64,
    pub selection_end: i64,
    #[serde(default)]
    pub starred: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub starred: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Version {
    pub id: i64,
    pub note_id: String,
    pub content: String,
    pub created_at: i64,
    pub reason: String,
}
fn default_locale() -> String {
    "system".into()
}
fn default_font_size() -> i64 {
    16
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    pub theme: String,
    pub shortcut: String,
    pub pinned: bool,
    pub autostart: bool,
    pub active_id: String,
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default = "default_font_size")]
    pub font_size: i64,
    #[serde(default)]
    pub capture_shortcut: String,
    #[serde(default)]
    pub scratchpad_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Geometry {
    pub x: i32,
    pub y: i32,
    pub width: f64,
    pub height: f64,
}

// This is the complete data capability exposed to the webview. No paths or SQL.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Bootstrap {
        #[serde(default)]
        include_notes: Option<bool>,
    },
    DbInfo,
    ListNotes {
        query: String,
        deleted: bool,
    },
    GetNote {
        id: String,
    },
    CreateNote,
    SaveNote {
        id: String,
        content: String,
        revision: i64,
        selection_start: i64,
        selection_end: i64,
        #[serde(default)]
        base_revision: Option<i64>,
        #[serde(default)]
        writer_id: Option<String>,
    },
    SaveSelection {
        id: String,
        revision: i64,
        selection_start: i64,
        selection_end: i64,
    },
    SetActive {
        id: String,
    },
    Snapshot {
        id: String,
        revision: Option<i64>,
        reason: String,
    },
    ListVersions {
        id: String,
    },
    GetVersion {
        id: String,
        version_id: i64,
    },
    RestoreVersion {
        id: String,
        version_id: i64,
        expected_revision: i64,
    },
    TrashNote {
        id: String,
        revision: i64,
    },
    RestoreNote {
        id: String,
    },
    SetTheme {
        theme: String,
    },
    SetLocale {
        locale: String,
    },
    SetFontSize {
        font_size: i64,
    },
    SetStarred {
        id: String,
        starred: bool,
    },
    SearchNotes {
        query: String,
        deleted: bool,
        #[serde(default)]
        tag: Option<String>,
        #[serde(default)]
        starred_only: bool,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        backlink_target: Option<String>,
        #[serde(default)]
        open_tasks_only: bool,
        #[serde(default)]
        sort_by_title: bool,
    },
    ListTags,
    SearchHistory {
        query: String,
        #[serde(default)]
        limit: Option<usize>,
    },
    RestoreVersionAsNewNote {
        id: String,
        version_id: i64,
    },
    PurgeNote {
        id: String,
        #[serde(default)]
        expected_deleted_at: Option<i64>,
    },
    EmptyTrash {
        expected_ids: Vec<String>,
        #[serde(default)]
        expected_tokens: Option<Vec<crate::maintenance::TrashToken>>,
    },
    ImportFiles {
        files: Vec<crate::maintenance::ImportInput>,
        policy: crate::maintenance::ImportConflictPolicy,
    },
    IntegrityCheck,
    Vacuum,
    AppendScratchpad {
        text: String,
    },
}

pub struct Store {
    path: PathBuf,
    conn: Connection,
    last_writer: HashMap<String, (i64, Option<String>)>,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建便签数据目录：{e}"))?;
        }
        let mut conn = Connection::open(path).map_err(db_error)?;
        conn.busy_timeout(Duration::from_secs(3))
            .map_err(db_error)?;
        conn.execute_batch("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")
            .map_err(db_error)?;
        crate::schema::initialize(&mut conn, path)?;
        conn.execute_batch("PRAGMA journal_mode=WAL;")
            .map_err(db_error)?;
        Ok(Self {
            path: path.to_path_buf(),
            conn,
            last_writer: HashMap::new(),
        })
    }
    pub fn conn(&self) -> &Connection {
        &self.conn
    }
    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn open_readonly(path: &Path) -> Result<Connection> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(db_error)?;
        conn.execute_batch("PRAGMA query_only=ON; PRAGMA busy_timeout=3000;")
            .map_err(db_error)?;
        Ok(conn)
    }
    pub fn sqlite_version(&self) -> Result<String> {
        self.conn
            .query_row("SELECT sqlite_version()", [], |r| r.get(0))
            .map_err(db_error)
    }
    pub fn dispatch(&mut self, request: Request) -> Result<Value> {
        match request {
            Request::DbInfo => Ok(json!({
                "sqlite_version": self.sqlite_version()?,
                "schema_version": crate::schema::version(&self.conn)?,
            })),
            Request::Bootstrap { include_notes } => {
                let mut settings = self.settings()?;
                if include_notes == Some(false) {
                    let active = if !settings.active_id.is_empty() {
                        read_note_optional(&self.conn, &settings.active_id)?
                            .filter(|n| n.deleted_at.is_none())
                    } else {
                        None
                    };
                    let active = match active {
                        Some(n) => n,
                        None => {
                            let top_id: Option<String> = self
                                .conn
                                .query_row(
                                    "SELECT id FROM notes WHERE deleted_at IS NULL ORDER BY starred DESC, updated_at DESC, id LIMIT 1",
                                    [],
                                    |r| r.get(0),
                                )
                                .optional()
                                .map_err(db_error)?;
                            match top_id {
                                Some(id) => {
                                    let note = self.get(&id)?;
                                    self.set_setting("active_id", &note.id)?;
                                    note
                                }
                                None => self.create()?,
                            }
                        }
                    };
                    settings.active_id.clone_from(&active.id);
                    return Ok(
                        json!({"notes": Vec::<Summary>::new(), "active": active, "settings": settings}),
                    );
                }
                let mut notes = self.list("", false)?;
                let active = if notes.iter().any(|n| n.id == settings.active_id) {
                    self.get(&settings.active_id)?
                } else if let Some(n) = notes.first() {
                    let active = self.get(&n.id)?;
                    self.set_setting("active_id", &active.id)?;
                    active
                } else {
                    let active = self.create()?;
                    let (title, preview) = compute_title_and_preview(&active.content);
                    notes.push(Summary {
                        id: active.id.clone(),
                        title,
                        preview,
                        updated_at: active.updated_at,
                        deleted_at: active.deleted_at,
                        starred: active.starred,
                    });
                    active
                };
                settings.active_id.clone_from(&active.id);
                Ok(json!({"notes":notes, "active":active, "settings":settings}))
            }
            Request::ListNotes { query, deleted } => Ok(json!(self.list(&query, deleted)?)),
            Request::GetNote { id } => Ok(json!(self.get(&id)?)),
            Request::CreateNote => Ok(json!(self.create()?)),
            Request::SaveNote {
                id,
                content,
                revision,
                selection_start,
                selection_end,
                base_revision,
                writer_id,
            } => self.save_checked(
                &id,
                &content,
                revision,
                selection_start,
                selection_end,
                base_revision,
                writer_id.as_deref(),
            ),
            Request::SaveSelection {
                id,
                revision,
                selection_start,
                selection_end,
            } => {
                let changed =
                    self.conn
                        .query_row(
                            "SELECT CASE WHEN revision=?2 AND deleted_at IS NULL
                        AND (selection_start<>?3 OR selection_end<>?4) THEN content END
                     FROM notes WHERE id=?1",
                            params![id, revision, selection_start, selection_end],
                            |row| {
                                Ok(row.get_ref(0)?.as_str_or_null()?.map(|content| {
                                    selection(content, selection_start, selection_end)
                                }))
                            },
                        )
                        .optional()
                        .map_err(db_error)?
                        .ok_or("找不到这篇便签")?;
                if let Some((start, end)) = changed {
                    self.conn
                        .execute(
                            "UPDATE notes SET selection_start=?1, selection_end=?2
                        WHERE id=?3 AND revision=?4 AND deleted_at IS NULL
                        AND (selection_start<>?1 OR selection_end<>?2)",
                            params![start, end, id, revision],
                        )
                        .map_err(db_error)?;
                }
                Ok(Value::Null)
            }
            Request::SetActive { id } => {
                self.live(&id)?;
                self.set_setting("active_id", &id)?;
                Ok(Value::Null)
            }
            Request::Snapshot {
                id,
                revision,
                reason,
            } => {
                if !["idle", "interval", "switch", "hide", "quit", "history"]
                    .contains(&reason.as_str())
                {
                    return Err("未知的版本保存原因".into());
                }
                let tx = self.conn.transaction().map_err(db_error)?;
                let note = read_note(&tx, &id)?;
                if let Some(revision) = revision {
                    require_revision(&note, revision)?;
                } else if !["idle", "interval"].contains(&reason.as_str())
                    || note.deleted_at.is_some()
                {
                    return Err("无效的版本保存请求".into());
                }
                let inserted = snapshot(&tx, &note, &reason)?;
                tx.commit().map_err(db_error)?;
                Ok(json!({"inserted": inserted}))
            }
            Request::ListVersions { id } => Ok(json!(list_versions(&self.conn, &id)?)),
            Request::GetVersion { id, version_id } => {
                Ok(json!(get_version(&self.conn, &id, version_id)?))
            }
            Request::RestoreVersion {
                id,
                version_id,
                expected_revision,
            } => {
                let version = self.version(&id, version_id)?;
                let tx = self.conn.transaction().map_err(db_error)?;
                let mut note = read_note(&tx, &id)?;
                require_revision(&note, expected_revision)?;
                snapshot(&tx, &note, "before_restore")?;
                note.content = version.content;
                note.revision += 1;
                note.updated_at = now().max(note.updated_at + 1);
                note.selection_start = 0;
                note.selection_end = 0;
                let (title, preview) = compute_title_and_preview(&note.content);
                tx.execute(
                    "UPDATE notes SET content=?1, revision=?2, updated_at=?3, title=?4, preview=?5,
                     selection_start=0, selection_end=0 WHERE id=?6",
                    params![
                        note.content,
                        note.revision,
                        note.updated_at,
                        title,
                        preview,
                        id
                    ],
                )
                .map_err(db_error)?;
                snapshot(&tx, &note, "restore")?;
                tx.commit().map_err(db_error)?;
                self.last_writer.insert(id, (note.revision, None));
                Ok(json!(note))
            }
            Request::TrashNote { id, revision } => {
                let tx = self.conn.transaction().map_err(db_error)?;
                let note = read_note(&tx, &id)?;
                require_revision(&note, revision)?;
                let prev_seq: i64 = tx
                    .query_row(
                        "SELECT value FROM settings WHERE key='trash_seq'",
                        [],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(db_error)?
                    .and_then(|v| v.parse::<i64>().ok())
                    .unwrap_or(0);
                let deleted_at = now().max(note.updated_at + 1).max(prev_seq + 1);
                tx.execute(
                    "INSERT INTO settings(key,value) VALUES('trash_seq',?1)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [deleted_at.to_string()],
                )
                .map_err(db_error)?;
                snapshot(&tx, &note, "delete")?;
                tx.execute(
                    "UPDATE notes SET deleted_at=?1 WHERE id=?2",
                    params![deleted_at, id],
                )
                .map_err(db_error)?;
                let next_id: Option<String> = tx.query_row(
                    "SELECT id FROM notes WHERE deleted_at IS NULL ORDER BY (id=(SELECT value FROM settings WHERE key='active_id')) DESC,updated_at DESC,id LIMIT 1",
                    [], |r| r.get(0),
                ).optional().map_err(db_error)?;
                let next = match next_id {
                    Some(id) => read_note(&tx, &id)?,
                    None => insert_note(&tx)?,
                };
                set_active(&tx, &next.id)?;
                tx.commit().map_err(db_error)?;
                Ok(json!(next))
            }
            Request::RestoreNote { id } => {
                self.get(&id)?;
                self.conn
                    .execute("UPDATE notes SET deleted_at=NULL WHERE id=?1", [&id])
                    .map_err(db_error)?;
                Ok(json!(self.get(&id)?))
            }
            Request::SetTheme { theme } => {
                if !["light", "dark", "system"].contains(&theme.as_str()) {
                    return Err("未知的外观设置".into());
                }
                self.set_setting("theme", &theme)?;
                Ok(Value::Null)
            }
            Request::SetLocale { locale } => {
                if !["system", "zh-CN", "en-US"].contains(&locale.as_str()) {
                    return Err("未知的语言设置".into());
                }
                self.set_setting("locale", &locale)?;
                Ok(Value::Null)
            }
            Request::SetFontSize { font_size } => {
                if !(12..=28).contains(&font_size) {
                    return Err("字体大小超出允许范围（12–28px）".into());
                }
                self.set_setting("font_size", &font_size.to_string())?;
                Ok(Value::Null)
            }
            Request::SetStarred { id, starred } => {
                self.live(&id)?;
                self.conn
                    .execute(
                        "UPDATE notes SET starred=?1 WHERE id=?2 AND deleted_at IS NULL",
                        params![starred, id],
                    )
                    .map_err(db_error)?;
                Ok(json!(self.get(&id)?))
            }
            Request::SearchNotes {
                query,
                deleted,
                tag,
                starred_only,
                limit,
                backlink_target,
                open_tasks_only,
                sort_by_title,
            } => {
                let params = crate::search::SearchParams {
                    query,
                    deleted,
                    tag,
                    starred_only,
                    limit,
                    backlink_target,
                    open_tasks_only,
                    sort_by_title,
                };
                Ok(json!(crate::search::search_notes(&self.conn, &params)?))
            }
            Request::ListTags => Ok(json!(crate::search::list_tags(&self.conn)?)),
            Request::SearchHistory { query, limit } => Ok(json!(crate::search::search_history(
                &self.conn,
                &query,
                limit.unwrap_or(50),
                None,
            )?)),
            Request::RestoreVersionAsNewNote { id, version_id } => {
                let note = crate::maintenance::restore_version_as_new_note(
                    &mut self.conn,
                    &id,
                    version_id,
                )?;
                Ok(json!(note))
            }
            Request::PurgeNote {
                id,
                expected_deleted_at,
            } => Ok(json!(crate::maintenance::purge_trashed_note_checked(
                &mut self.conn,
                &id,
                expected_deleted_at
            )?)),
            Request::EmptyTrash {
                expected_ids,
                expected_tokens,
            } => Ok(json!(crate::maintenance::empty_trash_checked(
                &mut self.conn,
                &expected_ids,
                expected_tokens.as_deref()
            )?)),
            Request::ImportFiles { files, policy } => {
                let report = crate::maintenance::import_files(&mut self.conn, &files, policy)?;
                for id in &report.imported_ids {
                    self.last_writer.remove(id);
                }
                Ok(json!(report))
            }
            Request::IntegrityCheck => Ok(json!(crate::maintenance::integrity_check(
                &self.conn, &self.path
            )?)),
            Request::Vacuum => Ok(json!(crate::maintenance::vacuum_database(
                &mut self.conn,
                &self.path,
                None
            )?)),
            Request::AppendScratchpad { text } => self.append_scratchpad(&text),
        }
    }
    pub fn get(&self, id: &str) -> Result<Note> {
        read_note(&self.conn, id)
    }
    fn live(&self, id: &str) -> Result<Note> {
        let note = self.get(id)?;
        if note.deleted_at.is_some() {
            return Err("这篇便签已在回收站，请先恢复".into());
        }
        Ok(note)
    }
    pub fn create(&mut self) -> Result<Note> {
        let tx = self.conn.transaction().map_err(db_error)?;
        let note = insert_note(&tx)?;
        set_active(&tx, &note.id)?;
        tx.commit().map_err(db_error)?;
        Ok(note)
    }
    pub fn save(
        &mut self,
        id: &str,
        content: &str,
        revision: i64,
        start: i64,
        end: i64,
    ) -> Result<Value> {
        self.save_checked(id, content, revision, start, end, None, None)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn save_checked(
        &mut self,
        id: &str,
        content: &str,
        revision: i64,
        start: i64,
        end: i64,
        base_revision: Option<i64>,
        writer_id: Option<&str>,
    ) -> Result<Value> {
        if !(1..=9_007_199_254_740_990).contains(&revision) {
            return Err("无效的修订编号".into());
        }
        let tx = self.conn.transaction().map_err(db_error)?;
        let note = read_note(&tx, id)?;
        if note.deleted_at.is_some() {
            return Err("这篇便签已在回收站，请先恢复".into());
        }
        if revision == note.revision && content == note.content {
            return Ok(json!({"revision":note.revision,"committed":true,"wrote":false}));
        }
        if base_revision.is_some_and(|base| base > note.revision) {
            return Err("修订冲突：基线修订超前于已保存版本".into());
        }
        if revision == note.revision {
            return Err("修订冲突：同一修订不能保存不同的文字".into());
        }
        if revision < note.revision {
            return Ok(json!({"revision":note.revision,"committed":false,"wrote":false}));
        }
        if let Some(base) = base_revision {
            let same_writer = writer_id.is_some()
                && self
                    .last_writer
                    .get(id)
                    .is_some_and(|(rev, w)| *rev == note.revision && w.as_deref() == writer_id);
            if note.revision > base && !same_writer {
                return Err("修订冲突：正文已被其他操作更新".into());
            }
        }
        let (start, end) = selection(content, start, end);
        // Selection-only changes do not reorder notes. Revisions still advance on undo back to identical text.
        let updated_at = if content == note.content {
            note.updated_at
        } else {
            now().max(note.updated_at + 1)
        };
        let (title, preview) = compute_title_and_preview(content);
        tx.execute(
            "UPDATE notes SET content=?1, revision=?2, updated_at=?3, selection_start=?4,
             selection_end=?5, title=?6, preview=?7 WHERE id=?8 AND revision<?2",
            params![content, revision, updated_at, start, end, title, preview, id],
        )
        .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        self.last_writer
            .insert(id.to_string(), (revision, writer_id.map(str::to_string)));
        Ok(json!({"revision":revision,"committed":true,"wrote":true}))
    }
    pub fn list(&self, query: &str, deleted: bool) -> Result<Vec<Summary>> {
        list_notes(&self.conn, query, deleted)
    }
    pub fn version(&self, id: &str, version_id: i64) -> Result<Version> {
        get_version(&self.conn, id, version_id)
    }
    pub fn append_scratchpad(&mut self, clipped: &str) -> Result<Value> {
        let trimmed = clipped.trim();
        if trimmed.is_empty() {
            return Err("剪贴板中没有可追加的文本".into());
        }
        // Reserve the writer before selecting the scratchpad identity and its revision.
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let existing_id: Option<String> = tx
            .query_row(
                "SELECT n.id FROM settings s JOIN notes n ON n.id=s.value
                 WHERE s.key='scratchpad_id' AND n.deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_error)?;
        let (mut note, created) = match existing_id {
            Some(id) => (read_note(&tx, &id)?, false),
            None => {
                let n = insert_note(&tx)?;
                tx.execute(
                    "INSERT INTO settings(key,value) VALUES('scratchpad_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [&n.id],
                )
                .map_err(db_error)?;
                (n, true)
            }
        };
        let was_empty = note.content.is_empty();
        if !was_empty && !note.content.ends_with("\n\n") && !note.content.ends_with("\n\r\n") {
            if !note.content.ends_with('\n') {
                note.content.push('\n');
            }
            note.content.push('\n');
        }
        note.content.push_str(&trimmed.replace("\r\n", "\n"));
        (note.selection_start, note.selection_end) = if was_empty {
            let end = note.content.encode_utf16().count() as i64;
            (end, end)
        } else {
            selection(&note.content, note.selection_start, note.selection_end)
        };
        let (title, preview) = compute_title_and_preview(&note.content);
        note.revision += 1;
        note.updated_at = now().max(note.updated_at + 1);
        tx.execute(
            "UPDATE notes SET content=?1, revision=?2, updated_at=?3, title=?4, preview=?5,
             selection_start=?6, selection_end=?7 WHERE id=?8",
            params![
                note.content,
                note.revision,
                note.updated_at,
                title,
                preview,
                note.selection_start,
                note.selection_end,
                note.id
            ],
        )
        .map_err(db_error)?;
        snapshot(&tx, &note, "capture")?;
        tx.commit().map_err(db_error)?;
        self.last_writer
            .insert(note.id.clone(), (note.revision, None));
        Ok(json!({ "note": note, "created": created }))
    }
    pub fn settings(&self) -> Result<Settings> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT key, value FROM settings")
            .map_err(db_error)?;
        let mut values = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?
            .collect::<rusqlite::Result<HashMap<_, _>>>()
            .map_err(db_error)?;
        let font_size = values
            .remove("font_size")
            .and_then(|v| v.parse::<i64>().ok())
            .map(|n| n.clamp(12, 28))
            .unwrap_or(16);
        Ok(Settings {
            theme: values.remove("theme").unwrap_or_else(|| "system".into()),
            shortcut: values
                .remove("shortcut")
                .unwrap_or_else(|| "Ctrl+Alt+N".into()),
            pinned: values.remove("pinned").as_deref() == Some("true"),
            autostart: values.remove("autostart").as_deref() == Some("true"),
            active_id: values.remove("active_id").unwrap_or_default(),
            locale: values.remove("locale").unwrap_or_else(default_locale),
            font_size,
            capture_shortcut: values.remove("capture_shortcut").unwrap_or_default(),
            scratchpad_id: values.remove("scratchpad_id").unwrap_or_default(),
        })
    }
    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.conn
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
                r.get(0)
            })
            .optional()
            .map_err(db_error)
    }
    pub fn set_setting(&mut self, key: &str, value: &str) -> Result<()> {
        self.conn.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,value]).map_err(db_error)?;
        Ok(())
    }
    pub fn geometry(&self) -> Result<Option<Geometry>> {
        self.setting("geometry")?
            .map(|v| serde_json::from_str(&v).map_err(|_| "窗口位置记录无法读取".into()))
            .transpose()
    }
    pub fn set_geometry(&mut self, geometry: &Geometry) -> Result<()> {
        self.set_setting(
            "geometry",
            &serde_json::to_string(geometry).map_err(|e| e.to_string())?,
        )
    }
}
pub fn sqlite_version_tuple() -> (u32, u32, u32) {
    let n = rusqlite::version_number() as u32;
    (n / 1_000_000, n / 1_000 % 1_000, n % 1_000)
}

pub fn compute_title_and_preview(content: &str) -> (String, String) {
    let (first, body) = content.split_once('\n').unwrap_or((content, ""));
    let mut title: String = first.trim().chars().take(80).collect();
    if title.is_empty() {
        title.push_str("未命名");
    }
    // Match str::lines(): ignore one final terminator, and fold each inner LF/CRLF to a space.
    let body = body
        .strip_suffix("\r\n")
        .or_else(|| body.strip_suffix('\n'))
        .unwrap_or(body);
    let mut chars = body.chars().peekable();
    let preview = std::iter::from_fn(|| {
        Some(match chars.next()? {
            '\r' if chars.next_if_eq(&'\n').is_some() => ' ',
            '\n' => ' ',
            c => c,
        })
    })
    .take(100)
    .collect();
    (title, preview)
}

const RECENT_TRAY_SQL: &str = "SELECT id, title FROM notes WHERE deleted_at IS NULL
    ORDER BY starred DESC, updated_at DESC, id LIMIT ?1";

pub(super) fn recent_tray_notes(conn: &Connection, limit: u32) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare_cached(RECENT_TRAY_SQL).map_err(db_error)?;
    let rows = stmt
        .query_map([limit], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

fn read_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<Summary> {
    Ok(Summary {
        id: r.get(0)?,
        title: r.get(1)?,
        preview: r.get(2)?,
        updated_at: r.get(3)?,
        deleted_at: r.get(4)?,
        starred: r.get(5)?,
    })
}

pub(super) fn list_notes(conn: &Connection, query: &str, deleted: bool) -> Result<Vec<Summary>> {
    let (scope, order) = if deleted {
        ("deleted_at IS NOT NULL", "updated_at DESC, id")
    } else {
        ("deleted_at IS NULL", "starred DESC, updated_at DESC, id")
    };
    if query.is_empty() {
        let sql = format!("SELECT id, title, preview, updated_at, deleted_at, starred FROM notes WHERE {scope} ORDER BY {order}");
        let mut stmt = conn.prepare_cached(&sql).map_err(db_error)?;
        let rows = stmt.query_map([], read_summary).map_err(db_error)?;
        return rows.collect::<rusqlite::Result<_>>().map_err(db_error);
    }
    let (filter, arg, sql_is_exact, mut matches) = crate::search::sql_filter_and_match(query);
    if sql_is_exact {
        let sql = format!("SELECT id, title, preview, updated_at, deleted_at, starred FROM notes WHERE {scope}{filter} ORDER BY {order}");
        let mut stmt = conn.prepare_cached(&sql).map_err(db_error)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(arg.as_deref()), read_summary)
            .map_err(db_error)?;
        return rows.collect::<rusqlite::Result<_>>().map_err(db_error);
    }
    let sql = format!("SELECT id, title, preview, updated_at, deleted_at, starred, content FROM notes WHERE {scope}{filter} ORDER BY {order}");
    let mut stmt = conn.prepare_cached(&sql).map_err(db_error)?;
    let mut rows = stmt
        .query(rusqlite::params_from_iter(arg.as_deref()))
        .map_err(db_error)?;
    let mut out = Vec::new();
    while let Some(r) = rows.next().map_err(db_error)? {
        let text = r
            .get_ref(6)
            .map_err(db_error)?
            .as_str()
            .map_err(|e| db_error(e.into()))?;
        if !matches(text) {
            continue;
        }
        out.push(read_summary(r).map_err(db_error)?);
    }
    Ok(out)
}

pub(crate) fn insert_note(tx: &Connection) -> Result<Note> {
    let id = uuid::Uuid::new_v4().to_string();
    let (title, preview) = compute_title_and_preview("");
    tx.execute(
        "INSERT INTO notes(id,updated_at,title,preview) VALUES(?1,?2,?3,?4)",
        params![id, now(), title, preview],
    )
    .map_err(db_error)?;
    let note = read_note(tx, &id)?;
    snapshot(tx, &note, "create")?;
    Ok(note)
}
pub(crate) fn set_active(tx: &Connection, id: &str) -> Result<()> {
    tx.execute("INSERT INTO settings(key,value) VALUES('active_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [id]).map_err(db_error)?;
    Ok(())
}
fn read_note_optional(conn: &Connection, id: &str) -> Result<Option<Note>> {
    conn.query_row(
        "SELECT id, content, revision, updated_at, deleted_at, selection_start, selection_end, starred
         FROM notes WHERE id=?1",
        [id], |r| Ok(Note {
            id: r.get(0)?, content: r.get(1)?, revision: r.get(2)?, updated_at: r.get(3)?,
            deleted_at: r.get(4)?, selection_start: r.get(5)?, selection_end: r.get(6)?, starred: r.get(7)?,
        }),
    ).optional().map_err(db_error)
}
fn read_note(conn: &Connection, id: &str) -> Result<Note> {
    read_note_optional(conn, id)?.ok_or_else(|| "找不到这篇便签".into())
}
pub(crate) fn list_versions(conn: &Connection, id: &str) -> Result<Vec<Version>> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1)",
            [id],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    if !exists {
        return Err("找不到这篇便签".into());
    }
    let mut stmt = conn
        .prepare(
            "SELECT id,note_id,substr(content,1,120),created_at,reason FROM versions WHERE note_id=?1 ORDER BY id DESC",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map([id], read_version)
        .map_err(db_error)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(db_error)?;
    Ok(rows)
}

pub(crate) fn get_version(conn: &Connection, id: &str, version_id: i64) -> Result<Version> {
    conn.query_row(
        "SELECT id,note_id,content,created_at,reason FROM versions WHERE note_id=?1 AND id=?2",
        params![id, version_id],
        read_version,
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "找不到这个版本，可能已超出最近 200 个版本的保留范围".into())
}

fn read_version(r: &rusqlite::Row<'_>) -> rusqlite::Result<Version> {
    Ok(Version {
        id: r.get(0)?,
        note_id: r.get(1)?,
        content: r.get(2)?,
        created_at: r.get(3)?,
        reason: r.get(4)?,
    })
}
fn selection(content: &str, start: i64, end: i64) -> (i64, i64) {
    let len = content.encode_utf16().count() as i64;
    let start = start.clamp(0, len);
    (start, end.clamp(start, len))
}
fn require_revision(note: &Note, revision: i64) -> Result<()> {
    if note.deleted_at.is_some() {
        return Err("这篇便签已在回收站，请先恢复".into());
    }
    if note.revision != revision {
        return Err("正文尚未保存到最新修订，请重试".into());
    }
    Ok(())
}
fn snapshot(tx: &Connection, note: &Note, reason: &str) -> Result<bool> {
    let last: Option<String> = tx
        .query_row(
            "SELECT content FROM versions WHERE note_id=?1 ORDER BY id DESC LIMIT 1",
            [&note.id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if last.as_deref() == Some(note.content.as_str()) {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO versions(note_id,content,created_at,reason) VALUES(?1,?2,?3,?4)",
        params![note.id, note.content, now(), reason],
    )
    .map_err(db_error)?;
    trim_versions(tx, &note.id)?;
    Ok(true)
}

pub(crate) fn trim_versions(conn: &Connection, id: &str) -> Result<()> {
    const MAX_VERSIONS: i64 = 200;
    conn.execute(
        "DELETE FROM versions WHERE note_id=?1 AND id NOT IN
        (SELECT id FROM versions WHERE note_id=?1 ORDER BY id DESC LIMIT ?2)",
        params![id, MAX_VERSIONS],
    )
    .map_err(db_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    use std::sync::mpsc;

    #[test]
    fn tray_query_uses_the_v2_order_index_without_a_sort() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("notes.db")).unwrap();
        let mut explain = store
            .conn()
            .prepare(&format!("EXPLAIN QUERY PLAN {RECENT_TRAY_SQL}"))
            .unwrap();
        let plan: Vec<String> = explain
            .query_map([5], |row| row.get(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(plan.len(), 1, "{plan:?}");
        assert!(
            plan[0].contains("SEARCH notes USING INDEX notes_order"),
            "{plan:?}"
        );
    }

    #[test]
    fn bootstrap_executes_one_summary_select_for_both_empty_and_existing_notes() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("notes.db")).unwrap();
        let (tx, rx) = mpsc::channel();
        store
            .conn
            .trace_v2(
                TraceEventCodes::SQLITE_TRACE_STMT,
                Some(move |event: TraceEvent<'_>| {
                    if let TraceEvent::Stmt(_, sql) = event {
                        tx.send(sql.to_ascii_lowercase()).unwrap();
                    }
                }),
            )
            .unwrap();
        for _ in 0..2 {
            let boot = store
                .dispatch(Request::Bootstrap {
                    include_notes: None,
                })
                .unwrap();
            assert_eq!(boot["notes"].as_array().unwrap().len(), 1);
            let scans: Vec<_> = rx
                .try_iter()
                .filter(|sql| sql.contains("from notes") && sql.contains("order by"))
                .collect();
            assert_eq!(scans.len(), 1, "{scans:?}");
            assert!(!scans[0].contains("content"), "{}", scans[0]);
        }
    }
}
