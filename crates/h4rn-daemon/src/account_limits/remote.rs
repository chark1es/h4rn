//! Other machines' account limits through h4rn-connect (ADR-064).
//!
//! Each signed-in daemon pushes its own snapshot (`PUT /v1/account-limits`,
//! only the sources it read itself) and reads every machine's latest one
//! (`GET /v1/account-limits`). The service caches the read for
//! [`REMOTE_TTL`]; an older connect without the routes answers 404, which is
//! remembered for [`UNSUPPORTED_TTL`] so the daemon neither retries nor logs
//! it on every request.

use std::time::Duration;

use async_trait::async_trait;
use h4rn_protocol::{AccountLimitsMachineSnapshot, AccountLimitsReport};

/// How long other machines' snapshots are reused.
pub const REMOTE_TTL: Duration = Duration::from_secs(60);

/// How long a connect without the routes is left alone.
pub const UNSUPPORTED_TTL: Duration = Duration::from_secs(30 * 60);

/// A connect call's budget, so a slow connect never holds up the report.
pub const REMOTE_TIMEOUT: Duration = Duration::from_secs(5);

/// The shortest gap between two pushes.
pub const PUSH_MIN_GAP: Duration = Duration::from_secs(10);

/// Why a connect call did not succeed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemoteError {
    /// The daemon is not signed in.
    SignedOut,
    /// Connect predates shared account limits (404).
    Unsupported,
    /// Connect could not be reached or failed; the text is for the log.
    Failed(String),
}

/// What the service needs from connect.
#[async_trait]
pub trait RemoteLimits: Send + Sync {
    /// This daemon's connect machine id, or `None` when signed out.
    fn machine_id(&self) -> Option<String>;

    /// Stores this machine's own snapshot.
    async fn push(&self, report: &AccountLimitsReport) -> Result<(), RemoteError>;

    /// Every machine's latest snapshot, this one's included.
    async fn fetch(&self) -> Result<Vec<AccountLimitsMachineSnapshot>, RemoteError>;
}
