pub mod geometry;
mod store;
pub use store::*;

use futures_channel::oneshot;
use std::{path::PathBuf, sync::mpsc, thread};

type Job = Box<dyn FnOnce(&mut Result<Store>) + Send>;

/// One owner, one SQLite connection. A failed open can be retried without restarting.
#[derive(Clone)]
pub struct Database {
    sender: mpsc::Sender<Job>,
}
impl Database {
    pub fn new(path: PathBuf) -> Self {
        let (sender, receiver) = mpsc::channel::<Job>();
        thread::Builder::new()
            .name("notes-storage".into())
            .spawn(move || {
                let mut store = Store::open(&path);
                for job in receiver {
                    if store.is_err() {
                        store = Store::open(&path);
                    }
                    job(&mut store);
                }
            })
            .expect("cannot start storage thread");
        Self { sender }
    }
    pub async fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = oneshot::channel();
        self.sender
            .send(Box::new(move |store| {
                let result = match store {
                    Ok(s) => f(s),
                    Err(e) => Err(e.clone()),
                };
                let _ = tx.send(result);
            }))
            .map_err(|_| "本地存储线程已停止，请保留文字并重启应用".to_string())?;
        rx.await
            .map_err(|_| "本地存储没有返回保存结果".to_string())?
    }
    pub async fn request(&self, request: Request) -> Result<serde_json::Value> {
        self.call(move |store| store.dispatch(request)).await
    }
}
