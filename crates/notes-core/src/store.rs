use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, String>;
fn db_error(e: rusqlite::Error) -> String {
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
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Version {
    pub id: i64,
    pub note_id: String,
    pub content: String,
    pub created_at: i64,
    pub reason: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    pub theme: String,
    pub shortcut: String,
    pub pinned: bool,
    pub autostart: bool,
    pub active_id: String,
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
    Bootstrap,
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
}

pub struct Store {
    conn: Connection,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建便签数据目录：{e}"))?;
        }
        let mut conn = Connection::open(path).map_err(db_error)?;
        conn.busy_timeout(Duration::from_secs(3))
            .map_err(db_error)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
        )
        .map_err(db_error)?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(db_error)?;
        if version > 1 {
            return Err("数据由更高版本的随手记创建，请使用较新版本打开".into());
        }
        if version == 0 {
            let tx = conn.transaction().map_err(db_error)?;
            tx.execute_batch("CREATE TABLE notes (
                id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL, deleted_at INTEGER, selection_start INTEGER NOT NULL DEFAULT 0,
                selection_end INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL REFERENCES notes(id),
                content TEXT NOT NULL, created_at INTEGER NOT NULL, reason TEXT NOT NULL);
                CREATE INDEX versions_note ON versions(note_id, id DESC);
                CREATE INDEX notes_updated ON notes(deleted_at, updated_at DESC);
                CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                PRAGMA user_version=1;").map_err(db_error)?;
            tx.commit().map_err(db_error)?;
        }
        Ok(Self { conn })
    }
    pub fn dispatch(&mut self, request: Request) -> Result<Value> {
        match request {
            Request::Bootstrap => {
                let notes = self.list("", false)?;
                let settings = self.settings()?;
                let active = if notes.iter().any(|n| n.id == settings.active_id) {
                    self.get(&settings.active_id)?
                } else if let Some(n) = notes.first() {
                    self.get(&n.id)?
                } else {
                    self.create()?
                };
                self.set_setting("active_id", &active.id)?;
                Ok(
                    json!({"notes":self.list("", false)?, "active":active, "settings":self.settings()?}),
                )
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
            } => self.save(&id, &content, revision, selection_start, selection_end),
            Request::SaveSelection {
                id,
                revision,
                selection_start,
                selection_end,
            } => {
                let note = self.get(&id)?;
                let (start, end) = selection(&note.content, selection_start, selection_end);
                self.conn.execute("UPDATE notes SET selection_start=?1, selection_end=?2 WHERE id=?3 AND revision=?4 AND deleted_at IS NULL",
                    params![start,end,id,revision]).map_err(db_error)?;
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
            Request::ListVersions { id } => {
                self.get(&id)?;
                let mut stmt = self.conn.prepare("SELECT id,note_id,substr(content,1,120),created_at,reason FROM versions WHERE note_id=?1 ORDER BY id DESC").map_err(db_error)?;
                let rows = stmt
                    .query_map([id], read_version)
                    .map_err(db_error)?
                    .collect::<std::result::Result<Vec<_>, _>>()
                    .map_err(db_error)?;
                Ok(json!(rows))
            }
            Request::GetVersion { id, version_id } => Ok(json!(self.version(&id, version_id)?)),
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
                tx.execute("UPDATE notes SET content=?1, revision=?2, updated_at=?3, selection_start=0, selection_end=0 WHERE id=?4",
                    params![note.content,note.revision,note.updated_at,id]).map_err(db_error)?;
                snapshot(&tx, &note, "restore")?;
                tx.commit().map_err(db_error)?;
                Ok(json!(note))
            }
            Request::TrashNote { id, revision } => {
                let tx = self.conn.transaction().map_err(db_error)?;
                let note = read_note(&tx, &id)?;
                require_revision(&note, revision)?;
                snapshot(&tx, &note, "delete")?;
                tx.execute(
                    "UPDATE notes SET deleted_at=?1 WHERE id=?2",
                    params![now(), id],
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
        if !(1..=9_007_199_254_740_990).contains(&revision) {
            return Err("无效的修订编号".into());
        }
        let tx = self.conn.transaction().map_err(db_error)?;
        let note = read_note(&tx, id)?;
        if note.deleted_at.is_some() {
            return Err("这篇便签已在回收站，请先恢复".into());
        }
        if revision <= note.revision {
            if revision == note.revision && content != note.content {
                return Err("修订冲突：同一修订不能保存不同的文字".into());
            }
            return Ok(json!({"revision":note.revision,"committed":revision == note.revision}));
        }
        let (start, end) = selection(content, start, end);
        // Selection-only changes do not reorder notes. Revisions still advance on undo back to identical text.
        let updated_at = if content == note.content {
            note.updated_at
        } else {
            now().max(note.updated_at + 1)
        };
        tx.execute("UPDATE notes SET content=?1,revision=?2,updated_at=?3,selection_start=?4,selection_end=?5 WHERE id=?6 AND revision<?2",
            params![content,revision,updated_at,start,end,id]).map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(json!({"revision":revision,"committed":true}))
    }
    pub fn list(&self, query: &str, deleted: bool) -> Result<Vec<Summary>> {
        let mut stmt = self.conn.prepare("SELECT id,content,updated_at,deleted_at FROM notes WHERE (deleted_at IS NOT NULL)=?1 AND instr(lower(content),lower(?2))>0 ORDER BY updated_at DESC,id").map_err(db_error)?;
        let result = stmt
            .query_map(params![deleted, query], |r| {
                let content: String = r.get(1)?;
                let title: String = content
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(80)
                    .collect();
                Ok(Summary {
                    id: r.get(0)?,
                    title: if title.is_empty() {
                        "未命名".into()
                    } else {
                        title
                    },
                    preview: content
                        .lines()
                        .skip(1)
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(100)
                        .collect(),
                    updated_at: r.get(2)?,
                    deleted_at: r.get(3)?,
                })
            })
            .map_err(db_error)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(db_error);
        result
    }
    pub fn version(&self, id: &str, version_id: i64) -> Result<Version> {
        self.conn.query_row("SELECT id,note_id,content,created_at,reason FROM versions WHERE note_id=?1 AND id=?2",params![id,version_id],read_version).optional().map_err(db_error)?.ok_or_else(|| "找不到这个版本，可能已超出最近 200 个版本的保留范围".into())
    }
    pub fn settings(&self) -> Result<Settings> {
        Ok(Settings {
            theme: self.setting("theme")?.unwrap_or("system".into()),
            shortcut: self.setting("shortcut")?.unwrap_or("Ctrl+Alt+N".into()),
            pinned: self.setting("pinned")?.as_deref() == Some("true"),
            autostart: self.setting("autostart")?.as_deref() == Some("true"),
            active_id: self.setting("active_id")?.unwrap_or_default(),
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
fn insert_note(tx: &Transaction<'_>) -> Result<Note> {
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO notes(id,updated_at) VALUES(?1,?2)",
        params![id, now()],
    )
    .map_err(db_error)?;
    let note = read_note(tx, &id)?;
    snapshot(tx, &note, "create")?;
    Ok(note)
}
fn set_active(tx: &Transaction<'_>, id: &str) -> Result<()> {
    tx.execute("INSERT INTO settings(key,value) VALUES('active_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [id]).map_err(db_error)?;
    Ok(())
}
fn read_note(conn: &Connection, id: &str) -> Result<Note> {
    conn.query_row("SELECT id,content,revision,updated_at,deleted_at,selection_start,selection_end FROM notes WHERE id=?1",[id],|r|
        Ok(Note { id:r.get(0)?, content:r.get(1)?, revision:r.get(2)?, updated_at:r.get(3)?, deleted_at:r.get(4)?, selection_start:r.get(5)?, selection_end:r.get(6)? })
    ).optional().map_err(db_error)?.ok_or_else(|| "找不到这篇便签".into())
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
fn snapshot(tx: &Transaction<'_>, note: &Note, reason: &str) -> Result<bool> {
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
    tx.execute("DELETE FROM versions WHERE note_id=?1 AND id NOT IN (SELECT id FROM versions WHERE note_id=?1 ORDER BY id DESC LIMIT 200)",[&note.id]).map_err(db_error)?;
    Ok(true)
}
