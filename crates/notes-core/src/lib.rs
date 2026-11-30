pub mod geometry;
pub mod maintenance;
mod schema;
pub mod search;
mod store;
pub use store::*;

use futures_channel::oneshot;
use rusqlite::Connection;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};

type Job<S> = Box<dyn FnOnce(Result<&mut S>) + Send>;

/// The writer owns initialization and all mutations. The reader has its own WAL snapshot.
#[derive(Clone)]
pub struct Database {
    path: PathBuf,
    sender: mpsc::Sender<Job<Store>>,
    reader: mpsc::Sender<Job<Connection>>,
    history_cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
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
        thread::Builder::new()
            .name("notes-reader".into())
            .spawn(move || {
                // The first read waits for migration itself, even when the writer already has jobs queued.
                if first_attempt.recv().is_err() {
                    return;
                }
                serve(reads, None, || {
                    if !ready.load(Ordering::Acquire) {
                        // Initialization failed. A first read can drive the same retry as a write.
                        let (tx, rx) = mpsc::channel();
                        writer
                            .send(Box::new(move |store| {
                                let _ = tx.send(store.map(|_| ()));
                            }))
                            .map_err(|_| "本地存储线程已停止")?;
                        rx.recv().map_err(|_| "本地存储没有返回初始化结果")??;
                    }
                    Store::open_readonly(&reader_path)
                });
            })
            .expect("cannot start reader thread");
        Self {
            path,
            sender,
            reader,
            history_cancel: Arc::new(Mutex::new(None)),
        }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn open_readonly(&self) -> Result<Connection> {
        Store::open_readonly(&self.path)
    }
    pub fn cancel_history_search(&self) {
        if let Ok(mut guard) = self.history_cancel.lock() {
            if let Some(flag) = guard.take() {
                flag.store(true, Ordering::Relaxed);
            }
        }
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
            } => {
                let params = search::SearchParams {
                    query,
                    deleted,
                    tag,
                    starred_only,
                    limit,
                };
                self.read_call(move |conn| {
                    Ok(serde_json::json!(search::search_notes(conn, &params)?))
                })
                .await
            }
            Request::ListTags => {
                self.read_call(move |conn| Ok(serde_json::json!(search::list_tags(conn)?)))
                    .await
            }
            Request::SearchHistory { query, limit } => {
                let cancel = Arc::new(AtomicBool::new(false));
                if let Ok(mut guard) = self.history_cancel.lock() {
                    if let Some(prev) = guard.replace(cancel.clone()) {
                        prev.store(true, Ordering::Relaxed);
                    }
                }
                let path = self.path.clone();
                let limit = limit.unwrap_or(50);
                let (tx, rx) = oneshot::channel();
                thread::Builder::new()
                    .name("notes-history-scan".into())
                    .spawn(move || {
                        let result = Store::open_readonly(&path).and_then(|conn| {
                            search::search_history(&conn, &query, limit, Some(&cancel))
                                .map(|res| serde_json::json!(res))
                        });
                        let _ = tx.send(result);
                    })
                    .map_err(|e| format!("无法启动历史检索线程：{e}"))?;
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
