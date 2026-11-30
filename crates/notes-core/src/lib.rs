pub mod geometry;
mod schema;
mod store;
pub use store::*;

use futures_channel::oneshot;
use rusqlite::Connection;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
};

type Job<S> = Box<dyn FnOnce(Result<&mut S>) + Send>;

/// The writer owns initialization and all mutations. The reader has its own WAL snapshot.
#[derive(Clone)]
pub struct Database {
    sender: mpsc::Sender<Job<Store>>,
    reader: mpsc::Sender<Job<Connection>>,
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
                    Store::open_readonly(&path)
                });
            })
            .expect("cannot start reader thread");
        Self { sender, reader }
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
        if let Request::ListNotes { query, deleted } = request {
            return self
                .read_call(move |conn| {
                    Ok(serde_json::json!(store::list_notes(conn, &query, deleted)?))
                })
                .await;
        }
        self.call(move |store| store.dispatch(request)).await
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
