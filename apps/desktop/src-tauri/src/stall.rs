//! Giving up on a download that stopped receiving bytes.
//!
//! An update download holds the updater's single action slot, so one that
//! hangs (a dead connection the OS has not noticed, a proxy that stopped
//! forwarding) would block every later check and install. An overall
//! timeout would cut off a large download on a slow but working link;
//! instead the download fails once no bytes have arrived for a while.

use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a download may go without receiving a byte, including the wait
/// for the response to start.
pub const DOWNLOAD_STALL: Duration = Duration::from_secs(60);

/// When bytes last arrived.
pub struct Progress(Mutex<Instant>);

impl Default for Progress {
    /// Starts the clock now.
    fn default() -> Self {
        Self(Mutex::new(Instant::now()))
    }
}

impl Progress {
    /// Starts the clock now.
    pub fn new() -> Self {
        Self::default()
    }

    /// Records that bytes arrived.
    pub fn touch(&self) {
        *self.0.lock().unwrap_or_else(|poison| poison.into_inner()) = Instant::now();
    }

    fn idle(&self) -> Duration {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .elapsed()
    }
}

/// The download received nothing for this long.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stalled(pub Duration);

impl std::fmt::Display for Stalled {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "the download stalled: no data for {} s",
            self.0.as_secs()
        )
    }
}

/// Runs `work` until it finishes, or until `progress` has not been touched
/// for `stall`. A stalled `work` is dropped, which cancels it.
pub async fn until_stalled<T>(
    work: impl Future<Output = T>,
    progress: &Progress,
    stall: Duration,
) -> Result<T, Stalled> {
    let mut work = std::pin::pin!(work);
    loop {
        let left = stall.saturating_sub(progress.idle());
        if left.is_zero() {
            return Err(Stalled(stall));
        }
        if let Ok(output) = tokio::time::timeout(left, work.as_mut()).await {
            return Ok(output);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run<T>(future: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(future)
    }

    const STALL: Duration = Duration::from_millis(80);

    #[test]
    fn a_download_that_stops_receiving_fails() {
        let progress = Progress::new();
        let started = Instant::now();
        let result = run(until_stalled(
            async {
                // Two chunks, then the connection goes quiet for good.
                for _ in 0..2 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    progress.touch();
                }
                std::future::pending::<Vec<u8>>().await
            },
            &progress,
            STALL,
        ));
        assert_eq!(result, Err(Stalled(STALL)));
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(110), "{elapsed:?}");
        assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    }

    #[test]
    fn a_response_that_never_starts_fails() {
        let progress = Progress::new();
        let result = run(until_stalled(
            std::future::pending::<()>(),
            &progress,
            STALL,
        ));
        assert_eq!(result, Err(Stalled(STALL)));
    }

    #[test]
    fn a_slow_download_that_keeps_receiving_runs_past_the_stall_time() {
        let progress = Progress::new();
        let started = Instant::now();
        let result = run(until_stalled(
            async {
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    progress.touch();
                }
                vec![1_u8, 2, 3]
            },
            &progress,
            STALL,
        ));
        assert_eq!(result, Ok(vec![1, 2, 3]));
        assert!(started.elapsed() > STALL * 3, "not an overall timeout");
    }

    #[test]
    fn the_reason_names_the_stall() {
        assert_eq!(
            Stalled(DOWNLOAD_STALL).to_string(),
            "the download stalled: no data for 60 s"
        );
    }
}
