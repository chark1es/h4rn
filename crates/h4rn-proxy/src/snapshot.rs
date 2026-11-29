//! A latest-wins JSON cache file, written off the async workers.
//!
//! Catalogue caches change under a `std::sync::Mutex` that async tasks hold
//! briefly. Writing (and fsyncing) the file inside that lock would block a
//! runtime worker on disk I/O, so callers only serialize the snapshot under
//! their lock and hand the bytes here. One blocking task drains the queue:
//! writes never interleave on the shared temp file, and a burst of changes
//! collapses into a write of the newest snapshot.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

#[derive(Default)]
struct Queue {
    /// The newest snapshot not yet written.
    pending: Option<Vec<u8>>,
    /// Whether a drain task is running.
    writing: bool,
}

/// Writes snapshots of one cache file, newest first, one at a time.
pub struct SnapshotWriter {
    path: PathBuf,
    queue: Arc<Mutex<Queue>>,
}

impl std::fmt::Debug for SnapshotWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotWriter")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl SnapshotWriter {
    /// A writer for `path`. Nothing is written until [`Self::submit`].
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            queue: Arc::new(Mutex::new(Queue::default())),
        }
    }

    /// Queues `value` as the file's next content.
    ///
    /// Serializes at once (call it under the lock that guards the cache, so
    /// snapshots queue in the order the cache changed) and writes on a
    /// blocking thread. Outside a Tokio runtime the write happens inline.
    /// Persistence is a cache: a failed write is logged and dropped.
    pub fn submit(&self, value: &impl serde::Serialize) {
        let bytes = match serde_json::to_vec_pretty(value) {
            Ok(bytes) => bytes,
            Err(error) => {
                tracing::warn!(%error, path = %self.path.display(), "could not serialize a cache");
                return;
            }
        };
        {
            let mut queue = lock(&self.queue);
            queue.pending = Some(bytes);
            if queue.writing {
                return;
            }
            queue.writing = true;
        }
        let queue = Arc::clone(&self.queue);
        let path = self.path.clone();
        let drain = move || drain(&queue, &path);
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn_blocking(drain);
            }
            Err(_) => drain(),
        }
    }

    /// Waits until every queued snapshot is on disk (tests and shutdown).
    pub async fn flushed(&self) {
        loop {
            {
                let queue = lock(&self.queue);
                if !queue.writing && queue.pending.is_none() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

fn drain(queue: &Mutex<Queue>, path: &Path) {
    loop {
        let bytes = {
            let mut queue = lock(queue);
            match queue.pending.take() {
                Some(bytes) => bytes,
                None => {
                    queue.writing = false;
                    return;
                }
            }
        };
        if let Err(error) = write_atomic(path, &bytes) {
            tracing::warn!(%error, path = %path.display(), "could not persist a cache file");
        }
    }
}

fn lock(queue: &Mutex<Queue>) -> MutexGuard<'_, Queue> {
    queue
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Writes `bytes` to `path` atomically: a private temp file, then rename.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let temporary = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&temporary, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_newest_snapshot_wins() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("cache.json");
        let writer = SnapshotWriter::new(&path);
        for value in 0..200 {
            writer.submit(&serde_json::json!({ "value": value }));
        }
        writer.flushed().await;
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).expect("file")).expect("json");
        assert_eq!(written["value"], 199);
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn outside_a_runtime_the_write_is_inline() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("cache.json");
        SnapshotWriter::new(&path).submit(&serde_json::json!({ "value": 1 }));
        assert!(path.is_file());
    }
}
