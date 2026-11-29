//! The daemon-facing proxy service.
//!
//! Owns profile metadata, capability and catalogue caches, and the event
//! broadcast. Capabilities are cached for a short TTL and invalidated whenever
//! a request fails, so a proxy restart or a flipped management flag is noticed
//! without polling.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::Utc;
use h4rn_protocol::{
    HarnessKind, ProxyCapabilities, ProxyEvent, ProxyFailoverChoice, ProxyFailoverPolicy,
    ProxyLimits, ProxyModel, ProxyModelCatalog, ProxyProfile, ProxyProfileDraft, ProxyProfileId,
    ProxyProfilePatch, ProxyTestReport,
};
use reqwest::Client;
use tokio::sync::{broadcast, watch};

use crate::error::{ProxyError, ProxyErrorKind};
use crate::failover::pick_failover;
use crate::limits::read_limits;
use crate::models::list_models;
use crate::overrides::{HarnessOverride, ProxyTarget, for_harness};
use crate::probe::ProbeTarget;
use crate::profiles::{ProfileStore, ResolvedProfile};
use crate::secret::SecretStore;
use crate::snapshot::SnapshotWriter;

/// Default capability cache lifetime.
pub const DEFAULT_CAPABILITY_TTL: Duration = Duration::from_secs(5 * 60);

const EVENT_CAPACITY: usize = 64;
/// Last catalogue per profile, beside the profile metadata. No secrets.
const CATALOG_FILE: &str = "proxy-models.json";
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
/// How often a read restarts because its profile was edited mid-flight.
const MAX_STALE_RETRIES: usize = 2;

type ModelsResult = Result<ProxyModelCatalog, ProxyError>;

/// Catalogues and the reads that refresh them, under one lock.
#[derive(Default)]
struct CatalogState {
    /// Last catalogue per profile id.
    catalogs: HashMap<String, ProxyModelCatalog>,
    /// Bumped by every [`ProxyService::invalidate`]; a read only lands in the
    /// cache when its profile's generation is unchanged since it started.
    generations: HashMap<String, u64>,
    /// The read running for each profile, shared by every caller.
    inflight: HashMap<String, Inflight>,
}

impl CatalogState {
    fn generation(&self, id: &str) -> u64 {
        self.generations.get(id).copied().unwrap_or(0)
    }
}

struct Inflight {
    /// Generation the read started under.
    generation: u64,
    /// Identifies the leader, so only it removes the entry.
    token: u64,
    /// Settles with the leader's result.
    done: watch::Receiver<Option<ModelsResult>>,
}

/// What one caller of [`ProxyService::models`] does.
enum Role {
    /// Runs the read and publishes the result.
    Lead {
        generation: u64,
        token: u64,
        done: watch::Sender<Option<ModelsResult>>,
    },
    /// Waits on another caller's read.
    Follow(watch::Receiver<Option<ModelsResult>>),
}

/// Removes a leader's in-flight entry however its read ends (including when
/// its future is dropped), so followers can take over.
struct InflightGuard<'a> {
    state: &'a Mutex<CatalogState>,
    id: &'a str,
    token: u64,
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .inflight
            .get(self.id)
            .is_some_and(|inflight| inflight.token == self.token)
        {
            state.inflight.remove(self.id);
        }
    }
}

/// Result of applying the proxy to one harness session.
#[derive(Clone, PartialEq, Eq)]
pub struct AppliedOverride {
    /// Profile that matched.
    pub profile_id: ProxyProfileId,
    /// That profile's label, for messages.
    pub profile_name: String,
    /// Environment variables for the child.
    pub env: std::collections::BTreeMap<String, String>,
    /// Model id the adapter should use.
    pub model: String,
    /// Whether the recipe is verified.
    pub verified: bool,
    /// Caveat, if any.
    pub note: Option<String>,
}

impl std::fmt::Debug for AppliedOverride {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Values may be keys; only names are safe to log.
        f.debug_struct("AppliedOverride")
            .field("profile_id", &self.profile_id)
            .field("profile_name", &self.profile_name)
            .field("env", &self.env.keys().collect::<Vec<_>>())
            .field("model", &self.model)
            .field("verified", &self.verified)
            .field("note", &self.note)
            .finish()
    }
}

impl AppliedOverride {
    fn from_recipe(profile: &ResolvedProfile, recipe: HarnessOverride) -> Self {
        Self {
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            env: recipe.env,
            model: recipe.model,
            verified: recipe.verified,
            note: recipe.note,
        }
    }

    /// Whether this session would reach the proxy without a model.
    ///
    /// A thread on the harness's `default` alias (or with no model) resolves
    /// to none, and a routed harness then asks the proxy for its own default
    /// (Claude Code) or quietly bypasses it (OpenCode). The daemon refuses to
    /// start such a session instead.
    #[must_use]
    pub fn names_no_model(&self) -> bool {
        self.model.trim().is_empty()
    }
}

/// CLIProxyAPI profiles and probes.
pub struct ProxyService {
    store: Arc<ProfileStore>,
    catalog_file: SnapshotWriter,
    http: Client,
    capabilities: Mutex<HashMap<String, ProxyCapabilities>>,
    catalogs: Mutex<CatalogState>,
    read_tokens: AtomicU64,
    ttl: Duration,
    events: broadcast::Sender<ProxyEvent>,
}

impl std::fmt::Debug for ProxyService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyService")
            .field("store", &self.store)
            .field("ttl", &self.ttl)
            .finish_non_exhaustive()
    }
}

impl ProxyService {
    /// Opens the profile store under `dir` and builds a service.
    pub fn open(
        dir: impl AsRef<Path>,
        secrets: Arc<dyn SecretStore>,
        ttl: Duration,
    ) -> Result<Self, ProxyError> {
        let store = Arc::new(ProfileStore::open(&dir, secrets)?);
        let catalog_path = dir.as_ref().join(CATALOG_FILE);
        let catalogs = load_catalogs(&catalog_path, &store);
        let http = Client::builder()
            .timeout(HTTP_TIMEOUT)
            .user_agent(concat!("h4rn-proxy/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default();
        let (events, _) = broadcast::channel(EVENT_CAPACITY);
        Ok(Self {
            store,
            catalog_file: SnapshotWriter::new(catalog_path),
            http,
            capabilities: Mutex::new(HashMap::new()),
            catalogs: Mutex::new(CatalogState {
                catalogs,
                ..CatalogState::default()
            }),
            read_tokens: AtomicU64::new(0),
            ttl,
            events,
        })
    }

    /// Subscribes to profile, capability and catalogue changes.
    pub fn subscribe(&self) -> broadcast::Receiver<ProxyEvent> {
        self.events.subscribe()
    }

    /// Every profile, without secrets.
    pub fn profiles(&self) -> Vec<ProxyProfile> {
        self.store.public_profiles(&self.capabilities_cache())
    }

    /// One profile, without secrets.
    pub fn profile(&self, id: &ProxyProfileId) -> Result<ProxyProfile, ProxyError> {
        let caps = self.capabilities_cache().get(id.as_str()).cloned();
        let resolved = self.store.get(id).ok_or_else(|| not_found(id))?;
        Ok(ProxyProfile {
            id: resolved.id.clone(),
            name: resolved.name,
            base_url: resolved.base_url,
            default: resolved.default,
            has_management_key: resolved.management_key.is_some(),
            has_api_key: resolved.api_key.is_some(),
            harnesses: resolved.harnesses,
            capabilities: caps,
        })
    }

    /// Adds a profile and announces the new list.
    pub fn add_profile(&self, draft: ProxyProfileDraft) -> Result<ProxyProfile, ProxyError> {
        let profile = self.store.add(draft)?;
        let public = self.profile(&profile.id)?;
        self.emit_profiles();
        Ok(public)
    }

    /// Updates a profile and invalidates its caches.
    ///
    /// Invalidated after the edit lands, so a catalogue read that started
    /// against the old settings is discarded rather than cached.
    pub fn update_profile(
        &self,
        id: &ProxyProfileId,
        patch: ProxyProfilePatch,
    ) -> Result<ProxyProfile, ProxyError> {
        let profile = self.store.update(id, patch)?;
        self.invalidate(id);
        let public = self.profile(&profile.id)?;
        self.emit_profiles();
        Ok(public)
    }

    /// Removes a profile and its secrets.
    pub fn remove_profile(&self, id: &ProxyProfileId) -> Result<(), ProxyError> {
        self.store.remove(id)?;
        self.invalidate(id);
        self.emit_profiles();
        Ok(())
    }

    /// Sets one harness toggle.
    pub fn set_harness_override(
        &self,
        id: &ProxyProfileId,
        harness: HarnessKind,
        enabled: bool,
    ) -> Result<ProxyProfile, ProxyError> {
        let profile = self.store.set_harness_override(id, harness, enabled)?;
        let public = self.profile(&profile.id)?;
        self.emit_profiles();
        Ok(public)
    }

    /// Probes one profile and refreshes its cached capabilities.
    pub async fn test(&self, id: &ProxyProfileId) -> Result<ProxyTestReport, ProxyError> {
        let profile = self.store.get(id).ok_or_else(|| not_found(id))?;
        let report = crate::probe::probe(&self.http, &target(&profile)).await;
        self.store_capabilities(id, report.capabilities.clone());
        let _ = self.events.send(ProxyEvent::ProfileTested {
            profile_id: id.clone(),
            report: report.clone(),
        });
        Ok(report)
    }

    /// The cached catalogue when there is one and `refresh` is off, otherwise
    /// a fresh read (see [`Self::models`]).
    pub async fn models_cached(
        &self,
        id: &ProxyProfileId,
        refresh: bool,
    ) -> Result<ProxyModelCatalog, ProxyError> {
        if !refresh && let Some(catalog) = self.cached_models(id) {
            self.store.get(id).ok_or_else(|| not_found(id))?;
            return Ok(catalog);
        }
        self.models(id).await
    }

    /// The profile whose enabled toggle routes `kind`, if any.
    pub fn routed_profile(&self, kind: HarnessKind) -> Option<ProxyProfileId> {
        self.store.active_for(kind).map(|active| active.profile.id)
    }

    /// Reads (and caches) the merged model catalogue from the proxy.
    ///
    /// Concurrent callers for one profile share a single network read (two
    /// harnesses routed through one profile, a refresh racing the startup
    /// warm-up). A read that overlaps an edit of its profile is never cached:
    /// it starts again against the new settings.
    ///
    /// A failed read keeps the last catalogue: a proxy restart should not
    /// empty every picker. Only the capabilities are dropped so the next
    /// read re-probes.
    pub async fn models(&self, id: &ProxyProfileId) -> Result<ProxyModelCatalog, ProxyError> {
        let mut stale = 0;
        loop {
            let role = {
                let mut state = self.catalog_state();
                let generation = state.generation(id.as_str());
                match state.inflight.get(id.as_str()) {
                    Some(inflight) if inflight.generation == generation => {
                        Role::Follow(inflight.done.clone())
                    }
                    _ => {
                        let token = self.read_tokens.fetch_add(1, Ordering::Relaxed);
                        let (done, receiver) = watch::channel(None);
                        state.inflight.insert(
                            id.as_str().to_owned(),
                            Inflight {
                                generation,
                                token,
                                done: receiver,
                            },
                        );
                        Role::Lead {
                            generation,
                            token,
                            done,
                        }
                    }
                }
            };
            match role {
                Role::Follow(mut done) => match done.wait_for(Option::is_some).await {
                    Ok(result) => {
                        if let Some(result) = result.clone() {
                            return result;
                        }
                    }
                    // The leader was dropped mid-read; take over.
                    Err(_) => continue,
                },
                Role::Lead {
                    generation,
                    token,
                    done,
                } => {
                    let guard = InflightGuard {
                        state: &self.catalogs,
                        id: id.as_str(),
                        token,
                    };
                    let read = self.read_models(id, generation).await;
                    let result = match read {
                        Read::Current(result) => result,
                        Read::Stale(_) if stale < MAX_STALE_RETRIES => {
                            stale += 1;
                            // Followers of this read re-run the loop too.
                            drop(guard);
                            drop(done);
                            continue;
                        }
                        Read::Stale(result) => result,
                    };
                    // Publish before clearing the in-flight entry: a caller
                    // arriving in between joins this settled read instead of
                    // starting a second one.
                    let _ = done.send(Some(result.clone()));
                    drop(guard);
                    return result;
                }
            }
        }
    }

    /// One network read, cached only if `generation` is still current.
    async fn read_models(&self, id: &ProxyProfileId, generation: u64) -> Read {
        let profile = match self.store.get(id) {
            Some(profile) => profile,
            None => return Read::Current(Err(not_found(id))),
        };
        match list_models(&self.http, &profile).await {
            Ok(catalog) => {
                // A profile removed while its read was in flight is not
                // resurrected; removal also bumps the generation.
                let exists = self.store.get(id).is_some();
                {
                    let mut state = self.catalog_state();
                    if !exists || state.generation(id.as_str()) != generation {
                        return Read::Stale(Ok(catalog));
                    }
                    state
                        .catalogs
                        .insert(id.as_str().to_owned(), catalog.clone());
                    self.persist_catalogs(&state);
                }
                let _ = self.events.send(ProxyEvent::ModelsChanged {
                    profile_id: id.clone(),
                    catalog: catalog.clone(),
                });
                Read::Current(Ok(catalog))
            }
            Err(error) => {
                // A failure against settings that were edited (or removed)
                // mid-read says nothing about the profile as it is now: the
                // caller reads again instead of reporting the old URL's error.
                {
                    let state = self.catalog_state();
                    if self.store.get(id).is_none() || state.generation(id.as_str()) != generation {
                        return Read::Stale(Err(error));
                    }
                }
                // A 401/404 can mean the proxy restarted with a different
                // configuration; drop capabilities so the next read re-probes.
                self.forget_capabilities(id);
                Read::Current(Err(error))
            }
        }
    }

    /// Reads credential health and cooldowns.
    pub async fn limits(&self, id: &ProxyProfileId) -> Result<ProxyLimits, ProxyError> {
        let profile = self.store.get(id).ok_or_else(|| not_found(id))?;
        match read_limits(&self.http, &profile).await {
            Ok(limits) => {
                let _ = self.events.send(ProxyEvent::LimitsChanged {
                    profile_id: id.clone(),
                    limits: limits.clone(),
                });
                Ok(limits)
            }
            Err(error) => {
                self.forget_capabilities(id);
                Err(error)
            }
        }
    }

    /// Picks a model the proxy can serve after a limit.
    pub async fn pick_failover(
        &self,
        id: &ProxyProfileId,
        current: &str,
        policy: &ProxyFailoverPolicy,
    ) -> Result<Option<ProxyFailoverChoice>, ProxyError> {
        let catalog = self.models(id).await?;
        let limits = self.limits(id).await?;
        Ok(pick_failover(current, policy, &catalog.models, &limits))
    }

    /// Every failover candidate, best first (the head is [`Self::pick_failover`]).
    pub async fn eligible_failovers(
        &self,
        id: &ProxyProfileId,
        current: &str,
        policy: &ProxyFailoverPolicy,
    ) -> Result<Vec<ProxyFailoverChoice>, ProxyError> {
        let catalog = self.models(id).await?;
        let limits = self.limits(id).await?;
        Ok(crate::failover::eligible_failovers(
            current,
            policy,
            &catalog.models,
            &limits,
        ))
    }

    /// The override a session of `kind` should receive, if its profile is on.
    ///
    /// This is deliberately synchronous: a session start must not wait for a
    /// network probe. The thread's model is used as chosen; there is no
    /// default to fall back to.
    pub fn override_for(&self, kind: HarnessKind, model: &str) -> Option<AppliedOverride> {
        let active = self.store.active_for(kind)?;
        let target = ProxyTarget {
            profile_id: active.profile.id.as_str(),
            base_url: &active.profile.base_url,
            api_key: active.profile.api_key.as_deref(),
            model,
        };
        let recipe = for_harness(kind, &target);
        Some(AppliedOverride::from_recipe(&active.profile, recipe))
    }

    /// The cached capabilities for one profile, re-probing after the TTL.
    pub async fn capabilities(&self, id: &ProxyProfileId) -> Result<ProxyCapabilities, ProxyError> {
        if let Some(caps) = self.fresh_capabilities(id) {
            return Ok(caps);
        }
        self.forget_capabilities(id);
        Ok(self.test(id).await?.capabilities)
    }

    /// Reads per-call throughput from the fork's management API.
    ///
    /// Returns an empty list when the profile is reachable but the fork's
    /// performance route is absent: callers use [`Self::profiles`] capabilities
    /// to decide whether polling is worthwhile.
    pub async fn performance(
        &self,
        id: &ProxyProfileId,
        since: chrono::DateTime<Utc>,
        until: chrono::DateTime<Utc>,
        limit: u32,
    ) -> Result<Vec<crate::performance::PerformanceCall>, ProxyError> {
        let resolved = self.store.get(id).ok_or_else(|| not_found(id))?;
        let capabilities = self.capabilities(id).await?;
        if !capabilities.performance {
            return Err(ProxyError::new(
                ProxyErrorKind::ManagementUnavailable,
                "this CLIProxyAPI does not expose /v8/management/performance",
            )
            .with_hint("Metering falls back to the harness stream; nothing was counted twice"));
        }
        crate::performance::read_performance(&self.http, &target(&resolved), since, until, limit)
            .await
    }

    /// Drops cached capabilities and catalogue for one profile, on disk too.
    ///
    /// Called when the profile is edited or removed: its old catalogue may
    /// describe a different proxy. A read already in flight for it will not
    /// be cached.
    pub fn invalidate(&self, id: &ProxyProfileId) {
        self.forget_capabilities(id);
        let mut state = self.catalog_state();
        *state.generations.entry(id.as_str().to_owned()).or_default() += 1;
        if state.catalogs.remove(id.as_str()).is_some() {
            self.persist_catalogs(&state);
        }
    }

    /// Waits until the catalogue file reflects every change so far.
    pub async fn catalogs_persisted(&self) {
        self.catalog_file.flushed().await;
    }

    fn forget_capabilities(&self, id: &ProxyProfileId) {
        self.capabilities_cache().remove(id.as_str());
    }

    /// The model catalogue cached from the last read, if any.
    pub fn cached_models(&self, id: &ProxyProfileId) -> Option<ProxyModelCatalog> {
        self.catalog_state().catalogs.get(id.as_str()).cloned()
    }

    /// Cached model ids for pickers.
    pub fn model_ids(&self, id: &ProxyProfileId) -> Vec<String> {
        self.cached_models(id)
            .map(|catalog| catalog.models.into_iter().map(|model| model.id).collect())
            .unwrap_or_default()
    }

    fn capabilities_cache(&self) -> MutexGuard<'_, HashMap<String, ProxyCapabilities>> {
        self.capabilities
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn store_capabilities(&self, id: &ProxyProfileId, capabilities: ProxyCapabilities) {
        self.capabilities_cache()
            .insert(id.as_str().to_owned(), capabilities);
    }

    fn catalog_state(&self) -> MutexGuard<'_, CatalogState> {
        self.catalogs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Queues the catalogue file for an atomic write off this thread.
    ///
    /// Called under the catalogue lock so snapshots queue in order; the
    /// write itself (with its fsync) runs on a blocking thread. Persistence
    /// is a cache: a failed write is logged and the in-memory catalogue
    /// stays authoritative for this run.
    fn persist_catalogs(&self, state: &CatalogState) {
        self.catalog_file.submit(&CatalogFile {
            catalogs: state
                .catalogs
                .iter()
                .map(|(id, catalog)| (id.clone(), catalog.clone()))
                .collect(),
        });
    }

    fn emit_profiles(&self) {
        let _ = self.events.send(ProxyEvent::ProfilesChanged {
            profiles: self.profiles(),
        });
    }

    /// Cached capabilities, re-probing values older than the TTL.
    ///
    /// Returns immediately; stale values are returned until an async caller
    /// refreshes them with [`Self::capabilities`]. The TTL still governs the
    /// cache because [`Self::capabilities`] removes stale entries first.
    fn fresh_capabilities(&self, id: &ProxyProfileId) -> Option<ProxyCapabilities> {
        let cached = self.capabilities_cache().get(id.as_str()).cloned()?;
        let age = Utc::now()
            .signed_duration_since(cached.detected_at)
            .to_std()
            .unwrap_or_default();
        (age < self.ttl).then_some(cached)
    }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct CatalogFile {
    #[serde(default)]
    catalogs: BTreeMap<String, ProxyModelCatalog>,
}

/// Loads the last catalogues, keeping only profiles that still exist.
fn load_catalogs(path: &Path, store: &ProfileStore) -> HashMap<String, ProxyModelCatalog> {
    let file: CatalogFile = match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            tracing::warn!(%error, "ignoring an unreadable proxy model catalogue");
            CatalogFile::default()
        }),
        Err(_) => CatalogFile::default(),
    };
    file.catalogs
        .into_iter()
        .filter(|(id, _)| store.get(&ProxyProfileId::new(id.clone())).is_some())
        .collect()
}

/// How a leader's read ended.
enum Read {
    /// The result reflects the profile as it is now (and was cached).
    Current(ModelsResult),
    /// The profile was edited or removed during the read; nothing was cached.
    Stale(ModelsResult),
}

fn not_found(id: &ProxyProfileId) -> ProxyError {
    ProxyError::new(
        ProxyErrorKind::NotFound,
        format!("proxy profile `{id}` does not exist"),
    )
    .with_hint("Refresh the profile list, then choose an existing profile")
}

fn target(profile: &ResolvedProfile) -> ProbeTarget {
    ProbeTarget::new(
        profile.base_url.clone(),
        profile.management_key.clone(),
        profile.api_key.clone(),
    )
}

/// A model id that is only served by the proxy, for live tests and diagnostics.
pub fn proxy_only_model(models: &[ProxyModel]) -> Option<&ProxyModel> {
    models
        .iter()
        .find(|model| model.source == h4rn_protocol::ProxyModelSource::OpenAi)
}
