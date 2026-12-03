pub mod geometry;
pub mod maintenance;
mod schema;
pub mod search;
mod store;
pub use store::*;

use futures_channel::oneshot;
use rusqlite::{Connection, InterruptHandle};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};

type Job<S> = Box<dyn FnOnce(Result<&mut S>) + Send>;

struct HistoryJob {
    query: String,
    limit: usize,
    reply: oneshot::Sender<Result<serde_json::Value>>,
}

#[derive(Default)]
struct HistoryQueue {
    pending: Option<HistoryJob>,
    active: Option<(Arc<AtomicBool>, InterruptHandle)>,
}

fn cancelled_history() -> serde_json::Value {
    serde_json::json!(search::HistorySearchResult {
        cancelled: true,
        ..Default::default()
    })
}

impl HistoryQueue {
    fn cancel(&mut self) {
        if let Some(job) = self.pending.take() {
            let _ = job.reply.send(Ok(cancelled_history()));
        }
        if let Some((flag, handle)) = &self.active {
            flag.store(true, Ordering::Release);
            handle.interrupt();
        }
    }
}

/// The writer owns initialization and all mutations. The reader has its own WAL snapshot.
#[derive(Clone)]
pub struct Database {
    path: PathBuf,
    sender: mpsc::Sender<Job<Store>>,
    reader: mpsc::Sender<Job<Connection>>,
    history: Arc<Mutex<HistoryQueue>>,
    wake_history: mpsc::SyncSender<()>,
}
impl Database {
    pub fn new(path: PathBuf) -> Self {
        let (sender, receiver) = mpsc::channel::<Job<Store>>();
        let (reader, reads) = mpsc::channel::<Job<Connection>>();
        let (initialized, first_attempt) = mpsc::channel();
        let ready = Arc::new(AtomicBool::new(false));
        let writer_ready = ready.clone();
        let writer_path = path.clone();
        thread::Builder::new()
            .name("notes-storage".into())
            .spawn(move || {
                let open = || {
                    let store = Store::open(&writer_path)?;
                    writer_ready.store(true, Ordering::Release);
                    Ok(store)
                };
                let store = open().ok();
                let _ = initialized.send(());
                serve(receiver, store, open);
            })
            .expect("cannot start storage thread");

        let writer = sender.clone();
        let reader_path = path.clone();
        let open_reader = move || {
            if !ready.load(Ordering::Acquire) {
                // Wait for initialization or let the writer retry a failed migration.
                let (tx, rx) = mpsc::channel();
                writer
                    .send(Box::new(move |store| {
                        let _ = tx.send(store.map(|_| ()));
                    }))
                    .map_err(|_| "本地存储线程已停止")?;
                rx.recv().map_err(|_| "本地存储没有返回初始化结果")??;
            }
            Store::open_readonly(&reader_path)
        };
        let open_history = open_reader.clone();
        thread::Builder::new()
            .name("notes-reader".into())
            .spawn(move || {
                if first_attempt.recv().is_ok() {
                    serve(reads, None, open_reader);
                }
            })
            .expect("cannot start reader thread");

        let history = Arc::new(Mutex::new(HistoryQueue::default()));
        let queue = history.clone();
        let (wake_history, wakes) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("notes-history-scan".into())
            .spawn(move || serve_history(wakes, queue, open_history))
            .expect("cannot start history reader thread");
        Self {
            path,
            sender,
            reader,
            history,
            wake_history,
        }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn open_readonly(&self) -> Result<Connection> {
        Store::open_readonly(&self.path)
    }
    pub fn cancel_history_search(&self) {
        self.history.lock().unwrap().cancel();
    }
    pub async fn recent_tray_notes(&self, limit: u32) -> Result<Vec<(String, String)>> {
        self.read_call(move |conn| store::recent_tray_notes(conn, limit))
            .await
    }
    pub fn shrink_idle_memory(&self) {
        // These best-effort hints run on the owning threads after their current jobs.
        let _ = self.sender.send(Box::new(|store| {
            if let Ok(store) = store {
                let _ = store.conn().execute_batch(
                    "PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;",
                );
            }
        }));
        let _ = self.reader.send(Box::new(|conn| {
            if let Ok(conn) = conn {
                let _ = conn.execute_batch("PRAGMA shrink_memory;");
            }
        }));
    }
    pub async fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        submit(&self.sender, f).await
    }
    pub async fn read_call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        submit(&self.reader, move |conn| f(conn)).await
    }
    pub async fn request(&self, request: Request) -> Result<serde_json::Value> {
        match request {
            Request::ListNotes { query, deleted } => {
                self.read_call(move |conn| {
                    Ok(serde_json::json!(store::list_notes(conn, &query, deleted)?))
                })
                .await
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
                let params = search::SearchParams {
                    query,
                    deleted,
                    tag,
                    starred_only,
                    limit,
                    backlink_target,
                    open_tasks_only,
                    sort_by_title,
                };
                self.read_call(move |conn| {
                    Ok(serde_json::json!(search::search_notes(conn, &params)?))
                })
                .await
            }
            Request::ListVersions { id } => {
                self.read_call(move |conn| {
                    Ok(serde_json::json!(store::list_versions(conn, &id)?))
                })
                .await
            }
            Request::GetVersion { id, version_id } => {
                self.read_call(move |conn| {
                    Ok(serde_json::json!(store::get_version(
                        conn, &id, version_id
                    )?))
                })
                .await
            }
            Request::ListTags => {
                self.read_call(move |conn| Ok(serde_json::json!(search::list_tags(conn)?)))
                    .await
            }
            Request::SearchHistory { query, limit } => {
                let (reply, rx) = oneshot::channel();
                {
                    let mut state = self.history.lock().unwrap();
                    state.cancel();
                    state.pending = Some(HistoryJob {
                        query,
                        limit: limit.unwrap_or(50),
                        reply,
                    });
                    if let Err(mpsc::TrySendError::Disconnected(_)) = self.wake_history.try_send(())
                    {
                        state.pending = None;
                        return Err("历史检索线程已中止".into());
                    }
                }
                rx.await.map_err(|_| "历史检索线程已中止".to_string())?
            }
            Request::IntegrityCheck => {
                let path = self.path.clone();
                self.read_call(move |conn| {
                    Ok(serde_json::json!(maintenance::integrity_check(
                        conn, &path
                    )?))
                })
                .await
            }
            other => self.call(move |store| store.dispatch(other)).await,
        }
    }
}

fn serve_history(
    wakes: mpsc::Receiver<()>,
    queue: Arc<Mutex<HistoryQueue>>,
    open: impl Fn() -> Result<Connection>,
) {
    for () in wakes {
        if queue.lock().unwrap().pending.is_none() {
            continue;
        }
        // Opening outside the lock lets a newer query supersede this one during migration.
        // Each completed scan releases its read-only connection and private page cache.
        let connection = open();
        let mut state = queue.lock().unwrap();
        let Some(job) = state.pending.take() else {
            continue;
        };
        let conn = match connection {
            Ok(conn) => conn,
            Err(error) => {
                let _ = job.reply.send(Err(error));
                continue;
            }
        };
        let flag = Arc::new(AtomicBool::new(false));
        state.active = Some((flag.clone(), conn.get_interrupt_handle()));
        drop(state);

        let result = search::search_history(&conn, &job.query, job.limit, Some(&flag))
            .map(|res| serde_json::json!(res));
        let mut state = queue.lock().unwrap();
        state.active = None;
        let result = if flag.load(Ordering::Acquire) {
            Ok(cancelled_history())
        } else {
            result
        };
        drop(state);
        let _ = job.reply.send(result);
    }
}

fn serve<S>(jobs: mpsc::Receiver<Job<S>>, mut state: Option<S>, open: impl Fn() -> Result<S>) {
    for job in jobs {
        let connection = match &mut state {
            Some(current) => Ok(current),
            None => open().map(|new| state.insert(new)),
        };
        job(connection);
    }
}

async fn submit<S, T: Send + 'static>(
    sender: &mpsc::Sender<Job<S>>,
    f: impl FnOnce(&mut S) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (tx, rx) = oneshot::channel();
    sender
        .send(Box::new(move |store| {
            let _ = tx.send(store.and_then(f));
        }))
        .map_err(|_| "本地存储线程已停止，请保留文字并重启应用".to_string())?;
    rx.await.map_err(|_| "本地存储没有返回结果".to_string())?
}
