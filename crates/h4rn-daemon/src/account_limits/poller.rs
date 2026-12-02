//! When the daemon reads every account in the background (ADR-064).
//!
//! Like T3 Code's provider-status refresh: the first read comes shortly
//! after start, then one every [`AccountLimitsInterval`] (default five
//! minutes, or never). A read in which a source failed is followed by one
//! re-read of just the failed sources [`RETRY_DELAY`] later. The next read
//! is always the last one plus the interval set *now*: a change re-plans it
//! at once, or as soon as a read that was running when it came finishes, so
//! shortening it can read at once while lengthening it never reads early.

use std::future::Future;
use std::time::Duration;

use h4rn_protocol::AccountLimitsInterval;
use tokio::sync::watch;
use tokio::time::Instant;

/// How long after start the first background read waits, so startup work
/// (and a daemon test that never asks) does not spawn CLIs.
pub const FIRST_POLL_DELAY: Duration = Duration::from_secs(15);

/// When a read with a failed source is retried, once.
pub const RETRY_DELAY: Duration = Duration::from_secs(30);

/// Which read the loop asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Poll {
    /// Every source.
    Full,
    /// Only the sources that failed in the last full read.
    RetryFailed,
}

/// Runs the background reads until `interval`'s sender is dropped.
///
/// `poll` performs one read and answers whether any source failed.
pub async fn run<F, Fut>(
    mut interval: watch::Receiver<AccountLimitsInterval>,
    first_delay: Duration,
    retry_delay: Duration,
    mut poll: F,
) where
    F: FnMut(Poll) -> Fut,
    Fut: Future<Output = bool>,
{
    let mut next = Instant::now() + first_delay;
    let mut retry_at: Option<Instant> = None;
    let mut last_poll: Option<Instant> = None;
    loop {
        let Some(period) = interval.borrow_and_update().period() else {
            retry_at = None;
            if interval.changed().await.is_err() {
                return;
            }
            continue;
        };
        // Re-planned from the setting as it is now, including a change made
        // while the last read was running (`changed` is not watched then).
        if let Some(last) = last_poll {
            next = last + period;
        }
        let (due, kind) = match retry_at {
            Some(retry) if retry < next => (retry, Poll::RetryFailed),
            _ => (next, Poll::Full),
        };
        tokio::select! {
            () = tokio::time::sleep_until(due) => {
                let failed = poll(kind).await;
                let now = Instant::now();
                match kind {
                    Poll::Full => {
                        last_poll = Some(now);
                        retry_at = failed.then_some(now + retry_delay);
                    }
                    Poll::RetryFailed => retry_at = None,
                }
            }
            changed = interval.changed() => {
                if changed.is_err() {
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    /// When each read happened (seconds since start) and what it was.
    type Log = Arc<Mutex<Vec<(u64, Poll)>>>;

    /// Starts the loop with `failing` deciding each read's outcome; returns
    /// the interval sender and the log of `(seconds since start, kind)`.
    fn start(
        failing: impl Fn(usize) -> bool + Send + 'static,
    ) -> (watch::Sender<AccountLimitsInterval>, Log) {
        let (sender, receiver) = watch::channel(AccountLimitsInterval::FiveMinutes);
        let log = Arc::new(Mutex::new(Vec::new()));
        let started = Instant::now();
        let record = Arc::clone(&log);
        tokio::spawn(run(receiver, FIRST_POLL_DELAY, RETRY_DELAY, move |kind| {
            let mut log = record.lock().expect("log");
            let index = log.len();
            log.push((started.elapsed().as_secs(), kind));
            let failed = failing(index);
            async move { failed }
        }));
        (sender, log)
    }

    fn taken(log: &Log) -> Vec<(u64, Poll)> {
        log.lock().expect("log").clone()
    }

    async fn wait(seconds: u64) {
        tokio::time::sleep(Duration::from_secs(seconds)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn reads_shortly_after_start_then_every_interval() {
        let (_sender, log) = start(|_| false);
        wait(14).await;
        assert!(taken(&log).is_empty());
        wait(2 + 600).await;
        assert_eq!(
            taken(&log),
            [(15, Poll::Full), (315, Poll::Full), (615, Poll::Full)]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_read_is_retried_once_after_thirty_seconds() {
        // The first full read and its retry fail; the retry is not retried.
        let (_sender, log) = start(|index| index < 2);
        wait(15 + 300 + 1).await;
        assert_eq!(
            taken(&log),
            [(15, Poll::Full), (45, Poll::RetryFailed), (315, Poll::Full)]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn off_stops_reading_and_a_new_interval_replans_from_the_last_read() {
        let (sender, log) = start(|_| false);
        wait(16).await;
        sender.send(AccountLimitsInterval::Off).expect("send");
        wait(3600).await;
        assert_eq!(taken(&log), [(15, Poll::Full)]);
        // Back on at one minute: the last read is long past, so read now,
        // then every minute.
        sender.send(AccountLimitsInterval::OneMinute).expect("send");
        wait(61).await;
        assert_eq!(
            taken(&log),
            [(15, Poll::Full), (3616, Poll::Full), (3676, Poll::Full)]
        );
        // Fifteen minutes from the last read, not from the change.
        wait(30).await;
        sender
            .send(AccountLimitsInterval::FifteenMinutes)
            .expect("send");
        wait(900).await;
        let log = taken(&log);
        assert_eq!(log.last(), Some(&(3676 + 900, Poll::Full)));
        assert_eq!(log.len(), 4);
    }

    /// Starts the loop with every read taking `hold`; returns the interval
    /// sender and the log of when each read started.
    fn start_slow(
        first: AccountLimitsInterval,
        hold: Duration,
    ) -> (watch::Sender<AccountLimitsInterval>, Log) {
        let (sender, receiver) = watch::channel(first);
        let log = Arc::new(Mutex::new(Vec::new()));
        let started = Instant::now();
        let record = Arc::clone(&log);
        tokio::spawn(run(receiver, FIRST_POLL_DELAY, RETRY_DELAY, move |kind| {
            record
                .lock()
                .expect("log")
                .push((started.elapsed().as_secs(), kind));
            async move {
                tokio::time::sleep(hold).await;
                false
            }
        }));
        (sender, log)
    }

    #[tokio::test(start_paused = true)]
    async fn an_interval_changed_during_a_read_replans_from_that_read() {
        // Five minutes, shortened to one while the first read (15 s → 45 s)
        // is still running: the next read is a minute after it ended.
        let (sender, log) = start_slow(AccountLimitsInterval::FiveMinutes, Duration::from_secs(30));
        wait(20).await;
        assert_eq!(taken(&log), [(15, Poll::Full)]);
        sender.send(AccountLimitsInterval::OneMinute).expect("send");
        wait(25 + 60 + 1).await;
        assert_eq!(taken(&log), [(15, Poll::Full), (105, Poll::Full)]);

        // Lengthened to fifteen minutes during the read at 105 s (ends at
        // 135 s): nothing a minute later, the next one fifteen after it.
        wait(10).await;
        sender
            .send(AccountLimitsInterval::FifteenMinutes)
            .expect("send");
        wait(900).await;
        assert_eq!(taken(&log).len(), 2, "never early: {:?}", taken(&log));
        wait(30).await;
        assert_eq!(taken(&log).last(), Some(&(135 + 900, Poll::Full)));
    }

    #[tokio::test(start_paused = true)]
    async fn the_loop_ends_with_its_service() {
        let (sender, log) = start(|_| false);
        drop(sender);
        wait(3600).await;
        assert!(taken(&log).is_empty());
    }
}
