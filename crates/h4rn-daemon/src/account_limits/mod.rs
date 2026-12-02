//! How much is left on every account this host's harnesses use (ADR-063).
//!
//! A harness that runs on its own account is read through its CLI (the
//! *local* source); a harness routed through a CLIProxyAPI profile uses that
//! profile's credentials, so each profile is a source of its own. When some
//! harnesses are routed and others are not, the report has both.
//!
//! - The local source covers the installed harnesses no profile routes, plus
//!   OpenCode, whose routing keeps the user's own providers. Only adapters
//!   with a limit read answer (Codex, Claude Code, OpenCode Go and
//!   Antigravity); the source is left out when none of them can report.
//! - Every profile is a source. Its `harnesses` are the installed harnesses
//!   it routes; a profile none routes is still listed, after the others.
//!
//! Each source is cached for [`CACHE_TTL`]. Concurrent requests share one
//! read per source, and a `refresh` reads again at most once every
//! [`REFRESH_INTERVAL`] per source, so a view-only device cannot make the
//! daemon spawn CLIs or call providers in a loop. Sources are read side by
//! side; a read runs on its own task, so a client that disconnects does not
//! cancel it for the others waiting on it.

pub mod merge;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use chrono::Utc;
use h4rn_harness::HarnessError;
use h4rn_protocol::{
    AccountLimit, AccountLimitSource, AccountLimitSourceKind, AccountLimitSourceState,
    AccountLimitState, AccountLimitsReport, HarnessKind, ProxyEvent, ProxyProfileId,
};
use h4rn_proxy::ProxyService;
use tokio::sync::watch;
use tokio::time::Instant;

use crate::harnesses::{HarnessCatalog, all_harness_kinds};
use crate::hosts::HostInventory;

/// How long a source's last read is served without reading again.
pub const CACHE_TTL: Duration = Duration::from_secs(60);

/// The shortest gap between two reads of one source a `refresh` may cause.
pub const REFRESH_INTERVAL: Duration = Duration::from_secs(10);

/// Backstop over each harness probe's own deadline.
const LOCAL_BACKSTOP: Duration = Duration::from_secs(30);

/// Backstop over the proxy reader's own budget.
const PROXY_BACKSTOP: Duration = Duration::from_secs(30);

/// The local source's id.
const LOCAL_ID: &str = "local";

/// One source's read: `None` for a local source with nothing to report, or
/// a profile that no longer exists.
type SourceRead = Option<AccountLimitSource>;

/// What one source covers in this report.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Plan {
    /// The harnesses read through their own CLIs.
    Local(Vec<HarnessKind>),
    /// One proxy profile and the harnesses it routes.
    Proxy {
        id: ProxyProfileId,
        harnesses: Vec<HarnessKind>,
    },
}

impl Plan {
    /// The cache key. The local key names its harnesses: routing one
    /// harness elsewhere makes the old read stale.
    fn key(&self) -> String {
        match self {
            Self::Local(kinds) => {
                let kinds: Vec<&str> = kinds.iter().map(|kind| kind.slug()).collect();
                format!("{LOCAL_ID}:{}", kinds.join(","))
            }
            Self::Proxy { id, .. } => format!("proxy:{id}"),
        }
    }
}

struct Cached {
    read: SourceRead,
    at: Instant,
}

#[derive(Default)]
struct State {
    cache: HashMap<String, Cached>,
    /// The read running for each key; it settles with `Some(read)`.
    inflight: HashMap<String, watch::Receiver<Option<SourceRead>>>,
}

/// Reads and caches account limits for the Usage page.
pub struct AccountLimitService {
    catalog: Arc<dyn HarnessCatalog>,
    hosts: Arc<HostInventory>,
    proxy: Arc<ProxyService>,
    state: Mutex<State>,
}

impl std::fmt::Debug for AccountLimitService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccountLimitService")
            .finish_non_exhaustive()
    }
}

impl AccountLimitService {
    /// Builds the service and starts dropping cached proxy reads whenever a
    /// profile changes (a new URL or key may name another proxy).
    pub fn new(
        catalog: Arc<dyn HarnessCatalog>,
        hosts: Arc<HostInventory>,
        proxy: Arc<ProxyService>,
    ) -> Arc<Self> {
        let service = Arc::new(Self {
            catalog,
            hosts,
            proxy: Arc::clone(&proxy),
            state: Mutex::new(State::default()),
        });
        let mut events = proxy.subscribe();
        let weak: Weak<Self> = Arc::downgrade(&service);
        tokio::spawn(async move {
            loop {
                let event = events.recv().await;
                let Some(service) = weak.upgrade() else {
                    return;
                };
                match event {
                    Ok(ProxyEvent::ProfilesChanged { .. })
                    | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        service
                            .lock()
                            .cache
                            .retain(|key, _| !key.starts_with("proxy:"));
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        service
    }

    /// Every source, local first, then the profiles that serve a harness,
    /// then the ones that serve none.
    pub async fn report(self: &Arc<Self>, refresh: bool) -> AccountLimitsReport {
        let plans = self.plans();
        let reads =
            futures::future::join_all(plans.iter().map(|plan| self.source(plan.clone(), refresh)))
                .await;
        let mut sources: Vec<AccountLimitSource> = plans
            .into_iter()
            .zip(reads)
            .filter_map(|(plan, read)| {
                let mut source = read?;
                if let Plan::Proxy { harnesses, .. } = plan {
                    source.harnesses = harnesses;
                }
                Some(source)
            })
            .collect();
        // Stable: profiles keep their own order within each group.
        sources.sort_by_key(|source| match source.kind {
            AccountLimitSourceKind::Local => 0,
            AccountLimitSourceKind::Proxy if !source.harnesses.is_empty() => 1,
            AccountLimitSourceKind::Proxy => 2,
        });
        let local = AccountLimitsReport {
            sources,
            checked_at: Utc::now(),
            remote_state: None,
        };
        merge::merge(&local, &merge::ThisMachine::default(), &[], None)
    }

    /// What each source covers right now.
    fn plans(&self) -> Vec<Plan> {
        let installed = self.hosts.installed_harnesses();
        let ordered: Vec<HarnessKind> = all_harness_kinds()
            .into_iter()
            .filter(|kind| installed.contains(kind))
            .collect();
        let routes: Vec<(HarnessKind, Option<ProxyProfileId>)> = ordered
            .iter()
            .map(|kind| (*kind, self.proxy.routed_profile(*kind)))
            .collect();
        let local: Vec<HarnessKind> = routes
            .iter()
            .filter(|(kind, route)| route.is_none() || reads_own_account_when_routed(*kind))
            .map(|(kind, _)| *kind)
            .collect();
        let mut plans = Vec::new();
        if !local.is_empty() {
            plans.push(Plan::Local(local));
        }
        for profile in self.proxy.profiles() {
            let harnesses = routes
                .iter()
                .filter(|(_, route)| route.as_ref() == Some(&profile.id))
                .map(|(kind, _)| *kind)
                .collect();
            plans.push(Plan::Proxy {
                id: profile.id,
                harnesses,
            });
        }
        plans
    }

    /// One source: from the cache when it is fresh enough, else from the
    /// read in flight for it, else from a new read.
    async fn source(self: &Arc<Self>, plan: Plan, refresh: bool) -> SourceRead {
        let key = plan.key();
        let mut done = {
            let mut state = self.lock();
            if let Some(cached) = state.cache.get(&key) {
                let age = cached.at.elapsed();
                let limit = if refresh { REFRESH_INTERVAL } else { CACHE_TTL };
                if age < limit {
                    return cached.read.clone();
                }
            }
            match state.inflight.get(&key) {
                Some(done) => done.clone(),
                None => {
                    let (sender, receiver) = watch::channel(None);
                    state.inflight.insert(key.clone(), receiver.clone());
                    let service = Arc::clone(self);
                    let task_key = key.clone();
                    tokio::spawn(async move {
                        let read = service.read(&plan).await;
                        {
                            let mut state = service.lock();
                            state.cache.insert(
                                task_key.clone(),
                                Cached {
                                    read: read.clone(),
                                    at: Instant::now(),
                                },
                            );
                            state.inflight.remove(&task_key);
                        }
                        let _ = sender.send(Some(read));
                    });
                    receiver
                }
            }
        };
        match done.wait_for(Option::is_some).await {
            Ok(read) => read.clone().flatten(),
            // The read's task ended without an answer (it panicked).
            Err(_) => {
                self.lock().inflight.remove(&key);
                None
            }
        }
    }

    async fn read(&self, plan: &Plan) -> SourceRead {
        match plan {
            Plan::Local(kinds) => self.read_local(kinds).await,
            Plan::Proxy { id, .. } => self.read_proxy(id).await,
        }
    }

    /// Reads every local harness that has a limit read, side by side.
    async fn read_local(&self, kinds: &[HarnessKind]) -> SourceRead {
        let reads = futures::future::join_all(kinds.iter().map(|kind| self.read_harness(*kind)));
        let accounts: Vec<AccountLimit> = reads.await.into_iter().flatten().collect();
        if accounts.is_empty() {
            return None;
        }
        Some(AccountLimitSource {
            id: LOCAL_ID.into(),
            kind: AccountLimitSourceKind::Local,
            label: String::new(),
            harnesses: accounts
                .iter()
                .filter_map(|account| account.harness)
                .collect(),
            state: AccountLimitSourceState::Ok,
            detail: None,
            accounts,
            checked_at: Utc::now(),
            ..AccountLimitSource::default()
        })
    }

    /// One harness's account, or `None` when its adapter has no limit read
    /// (or it is no longer installed).
    async fn read_harness(&self, kind: HarnessKind) -> Option<AccountLimit> {
        let adapter = self.catalog.get(kind)?;
        let detector = Arc::clone(&adapter);
        let install = tokio::task::spawn_blocking(move || detector.detect())
            .await
            .ok()
            .flatten()?;
        let result = tokio::time::timeout(LOCAL_BACKSTOP, adapter.read_account_limits(&install))
            .await
            .unwrap_or_else(|_| {
                Err(HarnessError::Transport {
                    harness: kind,
                    message: format!(
                        "the CLI did not report its limits within {}s",
                        LOCAL_BACKSTOP.as_secs()
                    ),
                })
            });
        match result {
            Ok(mut account) => {
                account.harness = Some(kind);
                Some(account)
            }
            Err(HarnessError::Unsupported { .. } | HarnessError::NotDetected { .. }) => None,
            Err(error) => {
                tracing::debug!(?kind, %error, "reading the local account limits failed");
                Some(AccountLimit {
                    id: kind.slug().to_owned(),
                    provider: provider_for(kind).to_owned(),
                    harness: Some(kind),
                    state: AccountLimitState::Error,
                    detail: Some(error.to_string()),
                    checked_at: Utc::now(),
                    ..AccountLimit::default()
                })
            }
        }
    }

    async fn read_proxy(&self, id: &ProxyProfileId) -> SourceRead {
        match tokio::time::timeout(PROXY_BACKSTOP, self.proxy.account_limits(id)).await {
            Ok(Ok(source)) => Some(source),
            // Removed while the report was being assembled.
            Ok(Err(_)) => None,
            Err(_) => {
                let label = self
                    .proxy
                    .profile(id)
                    .map(|profile| profile.name)
                    .unwrap_or_default();
                Some(AccountLimitSource {
                    id: id.as_str().to_owned(),
                    kind: AccountLimitSourceKind::Proxy,
                    label,
                    state: AccountLimitSourceState::Unreachable,
                    detail: Some(format!(
                        "the proxy did not answer within {}s",
                        PROXY_BACKSTOP.as_secs()
                    )),
                    checked_at: Utc::now(),
                    ..AccountLimitSource::default()
                })
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Whether `kind` keeps using its own signed-in account while a proxy
/// toggle routes it.
///
/// OpenCode does: routing adds the proxy as one more provider in the
/// generated `OPENCODE_CONFIG_CONTENT`, which OpenCode merges over the
/// user's own config, so the OpenCode Go subscription stays selectable (and
/// spendable) next to the proxy's models. Every other harness's routing
/// replaces its account for h4rn's sessions.
fn reads_own_account_when_routed(kind: HarnessKind) -> bool {
    kind == HarnessKind::Opencode
}

/// The provider a local harness's account belongs to.
fn provider_for(kind: HarnessKind) -> &'static str {
    match kind {
        HarnessKind::ClaudeCode => "claude",
        HarnessKind::Codex => "codex",
        HarnessKind::Opencode => "opencode-go",
        other => other.slug(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_local_key_names_its_harnesses() {
        let both = Plan::Local(vec![HarnessKind::ClaudeCode, HarnessKind::Codex]);
        let one = Plan::Local(vec![HarnessKind::Codex]);
        assert_ne!(both.key(), one.key());
        let proxy = Plan::Proxy {
            id: ProxyProfileId::new("home"),
            harnesses: vec![HarnessKind::Codex],
        };
        let unrouted = Plan::Proxy {
            id: ProxyProfileId::new("home"),
            harnesses: Vec::new(),
        };
        // A profile's read does not depend on which harnesses it serves.
        assert_eq!(proxy.key(), unrouted.key());
    }
}
