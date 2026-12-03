//! Capability probes (ADR-015).
//!
//! Nothing here parses a version to decide a feature. The flow is:
//!
//! 1. `HEAD /healthz` for liveness.
//! 2. A keyless `GET /v0/management/debug`: 404 means the routes are absent,
//!    401/403 means they exist and the response headers identify the build.
//! 3. Authenticated route probes (`/usage-queue`, `/v8/config`,
//!    `/v8/performance`, `/api-key-usage`, `/auth-files`, quota providers).
//! 4. Header-selected model-shape probes (`/v1/models` twice, `/v1beta/models`),
//!    once per stored access key. A model shape counts as present when any
//!    key reads it; a rejected key is reported by its label.
//!
//! A 404 only means "absent" once step 2 established that management routes
//! are live at all; otherwise "disabled" and "absent" are indistinguishable.

use std::time::{Duration, Instant};

use chrono::Utc;
use rein_protocol::{
    ProxyCapabilities, ProxyDiagnostic, ProxyDiagnosticLevel, ProxyManagementAccess,
    ProxyTestReport,
};
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use reqwest::{Client, Response, StatusCode};
use serde_json::Value;

/// Timeout for one probe request.
const PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// One client access key to probe the model routes with.
#[derive(Clone, Default)]
pub struct ProbeKey {
    /// The label diagnostics name it by; `None` for an unnamed key.
    pub label: Option<String>,
    /// The key, when stored. A labelled key without one is reported, not
    /// probed: without a key the proxy would only say it was rejected.
    pub secret: Option<String>,
    /// The secret store could not be read for this key (as opposed to it
    /// holding none).
    pub unreadable: bool,
}

impl std::fmt::Debug for ProbeKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProbeKey")
            .field("label", &self.label)
            .field("has_secret", &self.secret.is_some())
            .field("unreadable", &self.unreadable)
            .finish()
    }
}

/// What to probe.
#[derive(Clone)]
pub struct ProbeTarget {
    /// Root URL without a trailing slash.
    pub base_url: String,
    /// Management key, when stored.
    pub management_key: Option<String>,
    /// Client access keys, in order. With none, the client routes are
    /// probed once without a key.
    pub access_keys: Vec<ProbeKey>,
}

impl std::fmt::Debug for ProbeTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProbeTarget")
            .field("base_url", &self.base_url)
            .field("has_management_key", &self.management_key.is_some())
            .field("access_keys", &self.access_keys)
            .finish()
    }
}

impl ProbeTarget {
    /// Builds a target with at most one unnamed client key.
    pub fn new(
        base_url: impl Into<String>,
        management_key: Option<String>,
        api_key: Option<String>,
    ) -> Self {
        Self {
            base_url: base_url.into(),
            management_key,
            access_keys: api_key
                .map(|secret| {
                    vec![ProbeKey {
                        label: None,
                        secret: Some(secret),
                        unreadable: false,
                    }]
                })
                .unwrap_or_default(),
        }
    }

    /// Replaces the client keys with labelled ones.
    #[must_use]
    pub fn with_access_keys(mut self, keys: Vec<ProbeKey>) -> Self {
        self.access_keys = keys;
        self
    }
}

/// Runs every probe and returns capabilities plus diagnostics.
pub async fn probe(http: &Client, target: &ProbeTarget) -> ProxyTestReport {
    // A profile may be entered with `/v1`; probes target the listener root.
    let mut normalized = target.clone();
    normalized.base_url = crate::overrides::root_base(&normalized.base_url);
    let target = &normalized;
    let mut diagnostics = Vec::new();
    let mut capabilities = ProxyCapabilities::unreachable(Utc::now());
    let started = Instant::now();
    let health = health(http, &target.base_url).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    if let Err(error) = health {
        diagnostics.push(error);
        return ProxyTestReport {
            capabilities,
            latency_ms,
            diagnostics,
        };
    }
    capabilities.reachable = true;

    probe_management(http, target, &mut capabilities, &mut diagnostics).await;
    probe_management_routes(http, target, &mut capabilities, &mut diagnostics).await;
    probe_models(http, target, &mut capabilities, &mut diagnostics).await;

    diagnostics.sort_by_key(|diagnostic| match diagnostic.level {
        ProxyDiagnosticLevel::Error => 0,
        ProxyDiagnosticLevel::Warning => 1,
        ProxyDiagnosticLevel::Info => 2,
    });

    ProxyTestReport {
        capabilities,
        latency_ms,
        diagnostics,
    }
}

async fn health(http: &Client, base_url: &str) -> Result<(), ProxyDiagnostic> {
    let url = format!("{base_url}/healthz");
    let response = match http.head(&url).timeout(PROBE_TIMEOUT).send().await {
        Ok(response) => response,
        // Some reverse proxies refuse HEAD; a GET is still cheap.
        Err(_) => futures_get(http, &url).await.map_err(|_| {
            ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Error,
                "unreachable",
                "could not reach the proxy's /healthz endpoint",
                Some(
                    "Check the base URL, that CLIProxyAPI is running, and DNS/TLS reachability"
                        .into(),
                ),
            )
        })?,
    };
    if response.status().is_success() {
        Ok(())
    } else {
        Err(ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Error,
            "unhealthy",
            format!("/healthz returned HTTP {}", response.status()),
            Some("Check the proxy's logs; rein only routes to a healthy listener".into()),
        ))
    }
}

async fn futures_get(http: &Client, url: &str) -> reqwest::Result<Response> {
    http.get(url).timeout(PROBE_TIMEOUT).send().await
}

async fn probe_management(
    http: &Client,
    target: &ProbeTarget,
    capabilities: &mut ProxyCapabilities,
    diagnostics: &mut Vec<ProxyDiagnostic>,
) {
    let url = format!("{}/v0/management/debug", target.base_url);
    let response = match http.get(&url).timeout(PROBE_TIMEOUT).send().await {
        Ok(response) => response,
        Err(_) => {
            diagnostics.push(ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Warning,
                "management_probe_failed",
                "could not probe the management API",
                Some("The client API may still work; retry the test".into()),
            ));
            capabilities.management = ProxyManagementAccess::Unknown;
            return;
        }
    };
    read_capability_headers(response.headers(), capabilities);

    match response.status() {
        StatusCode::NOT_FOUND => {
            capabilities.management = ProxyManagementAccess::Disabled;
            diagnostics.push(ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Warning,
                "management_disabled",
                "the management API is not enabled on this proxy (routes return 404)",
                Some(
                    "Set `remote-management.secret-key` in CLIProxyAPI's config.yaml (or \
                     MANAGEMENT_PASSWORD) and restart it; rein can still use the client API"
                        .into(),
                ),
            ));
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            capabilities.management = ProxyManagementAccess::NeedsKey;
            if target.management_key.is_none() {
                diagnostics.push(ProxyDiagnostic::new(
                    ProxyDiagnosticLevel::Warning,
                    "management_key_missing",
                    "the management API is available but no management key is stored",
                    Some(
                        "Add the management key to this profile to read aliases, cooldowns and \
                         optional routes"
                            .into(),
                    ),
                ));
            }
        }
        status if status.is_success() => {
            capabilities.management = ProxyManagementAccess::Open;
            diagnostics.push(ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Warning,
                "management_open",
                "the management API answered without a key",
                Some(
                    "Configure `remote-management.secret-key` so the management plane is not open"
                        .into(),
                ),
            ));
        }
        status => {
            capabilities.management = ProxyManagementAccess::Unknown;
            diagnostics.push(ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Warning,
                "management_unexpected_status",
                format!("the keyless management probe returned HTTP {status}"),
                Some("Retry; if this persists, check the proxy's reverse-proxy rules".into()),
            ));
        }
    }
}

async fn probe_management_routes(
    http: &Client,
    target: &ProbeTarget,
    capabilities: &mut ProxyCapabilities,
    diagnostics: &mut Vec<ProxyDiagnostic>,
) {
    let Some(key) = target.management_key.as_deref() else {
        return;
    };
    if !matches!(
        capabilities.management,
        ProxyManagementAccess::NeedsKey
            | ProxyManagementAccess::Open
            | ProxyManagementAccess::Available
    ) {
        return;
    }

    let mut rejected = false;
    let routes = [
        ("/v0/management/usage-queue", "usage_queue"),
        ("/v0/management/usage", "legacy_usage"),
        ("/v0/management/api-key-usage", "api_key_usage"),
    ];
    for (path, feature) in routes {
        match get_status(http, &format!("{}{path}", target.base_url), key).await {
            Ok(Status::Ok(response)) => {
                let status = response.status();
                let ok = status.is_success();
                match feature {
                    "usage_queue" => capabilities.usage_queue = ok,
                    "legacy_usage" => capabilities.legacy_usage = ok,
                    "api_key_usage" => capabilities.api_key_usage = ok,
                    _ => {}
                }
            }
            Ok(Status::Rejected) => rejected = true,
            Ok(Status::Absent) => {}
            Err(()) => {}
        }
    }

    if rejected {
        capabilities.management = ProxyManagementAccess::NeedsKey;
        diagnostics.push(ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Error,
            "management_key_rejected",
            "the management API rejected the stored key",
            Some(
                "Replace the management key on this profile with the value of \
                 `remote-management.secret-key`, or the `MANAGEMENT_PASSWORD` environment value"
                    .into(),
            ),
        ));
        return;
    }
    if capabilities.management != ProxyManagementAccess::Open {
        capabilities.management = ProxyManagementAccess::Available;
    }

    // v8 config layout + ETag.
    if let Ok(Status::Ok(response)) = get_status(
        http,
        &format!("{}/v8/management/config", target.base_url),
        key,
    )
    .await
    {
        if response.status().is_success() {
            capabilities.v8_config = true;
            capabilities.v8_etag = response
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
        }
    }

    if let Ok(Status::Ok(response)) = get_status(
        http,
        &format!("{}/v8/management/performance?limit=1", target.base_url),
        key,
    )
    .await
        && response.status().is_success()
    {
        capabilities.performance = true;
    }

    match post_status(
        http,
        &format!("{}/v8/management/credentials/verify", target.base_url),
        key,
    )
    .await
    {
        // 400/422 means the route exists but the empty body is invalid; only
        // 404 proves the upstream-only route is absent.
        Ok(Status::Ok(response)) => {
            capabilities.credentials_verify = response.status() != StatusCode::NOT_FOUND;
        }
        Ok(Status::Absent) => capabilities.credentials_verify = false,
        Ok(Status::Rejected) | Err(()) => {}
    }

    if let Ok(Status::Ok(response)) = get_status(
        http,
        &format!(
            "{}/v0/management/auth-files?page=1&page_size=1",
            target.base_url
        ),
        key,
    )
    .await
        && response.status().is_success()
    {
        capabilities.cooldowns = true;
    }

    if let Ok(Status::Ok(response)) = get_status(
        http,
        &format!("{}/v0/management/quota/providers", target.base_url),
        key,
    )
    .await
        && response.status().is_success()
        && let Ok(value) = response.json::<Value>().await
    {
        capabilities.quota_providers = value
            .get("providers")
            .and_then(Value::as_array)
            .is_some_and(|providers| !providers.is_empty());
    }

    if capabilities.management == ProxyManagementAccess::Available
        && !capabilities.v8_config
        && !capabilities.usage_queue
        && !capabilities.api_key_usage
    {
        diagnostics.push(ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Info,
            "management_basic",
            "the management API is reachable but exposes none of the optional v8/usage routes",
            Some("This looks like an older CLIProxyAPI; client routing is unaffected".into()),
        ));
    }
}

async fn probe_models(
    http: &Client,
    target: &ProbeTarget,
    capabilities: &mut ProxyCapabilities,
    diagnostics: &mut Vec<ProxyDiagnostic>,
) {
    let keys = if target.access_keys.is_empty() {
        vec![ProbeKey::default()]
    } else {
        target.access_keys.clone()
    };
    // Read only to tell a key the fork restricts (`client-keys[].models`)
    // from a proxy that simply serves nothing, when a key lists no models.
    let config = match target.management_key.as_deref() {
        Some(key)
            if matches!(
                capabilities.management,
                ProxyManagementAccess::Available | ProxyManagementAccess::Open
            ) =>
        {
            crate::models::read_management_config(http, key, &target.base_url).await
        }
        _ => None,
    };
    // Statuses of `/v1/models` that were not about the key (404, 5xx), per
    // probed key: reported once for the route when every key saw the same,
    // by key otherwise.
    let mut probed = 0;
    let mut route_failures: Vec<(Option<String>, StatusCode)> = Vec::new();
    for key in &keys {
        // A named key with no secret to send: say so instead of probing
        // keyless and reporting the proxy's rejection.
        if let (Some(label), None) = (&key.label, &key.secret) {
            diagnostics.push(if key.unreadable {
                ProxyDiagnostic::new(
                    ProxyDiagnosticLevel::Error,
                    "client_key_unreadable",
                    format!("the secret for key “{label}” could not be read on this host"),
                    Some("Unlock the OS keychain on this host, or replace the key".into()),
                )
            } else {
                ProxyDiagnostic::new(
                    ProxyDiagnosticLevel::Error,
                    "client_key_missing",
                    format!("no secret is stored for key “{label}” on this host"),
                    Some("Replace the key to store it again".into()),
                )
            });
            continue;
        }
        let restricted = config.as_ref().is_some_and(|config| {
            key.secret
                .as_deref()
                .is_some_and(|secret| crate::models::key_allowlist(config, secret).is_some())
        });
        probed += 1;
        match probe_key_models(
            http,
            &target.base_url,
            key,
            restricted,
            capabilities,
            diagnostics,
        )
        .await
        {
            // The route itself is unreachable; every other key would say so
            // again.
            KeyProbe::Unreachable => break,
            KeyProbe::RouteStatus(status) => route_failures.push((key.label.clone(), status)),
            KeyProbe::Done => {}
        }
    }
    let shared = route_failures
        .first()
        .map(|(_, status)| *status)
        .filter(|first| {
            route_failures.len() == probed
                && route_failures.iter().all(|(_, status)| status == first)
        });
    match shared {
        Some(status) => diagnostics.push(auth_diagnostic(status, "client model list", None)),
        None => {
            for (label, status) in route_failures {
                diagnostics.push(auth_diagnostic(
                    status,
                    "client model list",
                    label.as_deref(),
                ));
            }
        }
    }
}

/// How one key's model probe ended.
enum KeyProbe {
    /// The model route answered (whatever it said about the key).
    Done,
    /// `/v1/models` failed for a reason that is not the key (404, 5xx).
    RouteStatus(StatusCode),
    /// The model route could not be reached at all.
    Unreachable,
}

/// Probes the three model shapes with one key, folding what it saw into
/// `capabilities` and reporting a rejected key. A route failure that is not
/// about the key is returned for the caller to report once.
async fn probe_key_models(
    http: &Client,
    base_url: &str,
    key: &ProbeKey,
    restricted: bool,
    capabilities: &mut ProxyCapabilities,
    diagnostics: &mut Vec<ProxyDiagnostic>,
) -> KeyProbe {
    let secret = key.secret.as_deref();
    // OpenAI shape: no identifying header at all.
    let openai = match client_get(http, &format!("{base_url}/v1/models"), secret, None).await {
        Ok(response) => response,
        Err(_) => {
            diagnostics.push(ProxyDiagnostic::new(
                ProxyDiagnosticLevel::Warning,
                "models_unreachable",
                "the client model list could not be read",
                Some("Check the client API key and the proxy's /v1 route".into()),
            ));
            return KeyProbe::Unreachable;
        }
    };
    let mut outcome = KeyProbe::Done;
    if openai.status().is_success() {
        let value = openai.json::<Value>().await.unwrap_or(Value::Null);
        let data = value.get("data").and_then(Value::as_array);
        let listed = data.is_some_and(|data| !data.is_empty());
        capabilities.openai_models |= listed;
        capabilities.fork_model_enrichment |= data.is_some_and(|data| {
            data.iter().any(|entry| {
                entry.get("max_output_length").is_some()
                    || entry.get("reasoning_parameters").is_some()
            })
        });
        if !listed && let Some(label) = &key.label {
            // Blame the key only when the fork's config restricts it;
            // otherwise the proxy may simply have nothing configured.
            diagnostics.push(if restricted {
                ProxyDiagnostic::new(
                    ProxyDiagnosticLevel::Warning,
                    "client_key_no_models",
                    format!(
                        "the access key “{label}” lists no models: its `client-keys` model list \
                         matches none the proxy serves"
                    ),
                    Some(
                        "Check that the key's `client-keys[].models` names models the proxy serves"
                            .into(),
                    ),
                )
            } else {
                ProxyDiagnostic::new(
                    ProxyDiagnosticLevel::Warning,
                    "client_key_no_models",
                    format!("the proxy lists no models for the access key “{label}”"),
                    Some("Check that the proxy has a provider or credential configured".into()),
                )
            });
        }
    } else if matches!(
        openai.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ) {
        diagnostics.push(auth_diagnostic(
            openai.status(),
            "client model list",
            key.label.as_deref(),
        ));
    } else {
        outcome = KeyProbe::RouteStatus(openai.status());
    }

    // Claude shape: Anthropic-Version selects the format, not the path.
    let claude = client_get(
        http,
        &format!("{base_url}/v1/models"),
        secret,
        Some(("anthropic-version", "2023-06-01")),
    )
    .await;
    if let Ok(response) = claude
        && response.status().is_success()
    {
        let value = response.json::<Value>().await.unwrap_or(Value::Null);
        capabilities.claude_models |=
            value
                .get("data")
                .and_then(Value::as_array)
                .is_some_and(|data| {
                    !data.is_empty()
                        && data.iter().any(|entry| {
                            entry.get("type").and_then(Value::as_str) == Some("model")
                                || entry.get("max_input_tokens").is_some()
                        })
                });
    }

    // Gemini shape.
    if let Ok(response) = client_get(http, &format!("{base_url}/v1beta/models"), secret, None).await
        && response.status().is_success()
    {
        let value = response.json::<Value>().await.unwrap_or(Value::Null);
        capabilities.gemini_models |= value
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|models| !models.is_empty());
    }
    outcome
}

fn auth_diagnostic(status: StatusCode, what: &str, label: Option<&str>) -> ProxyDiagnostic {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Error,
            "client_key_rejected",
            match label {
                Some(label) => {
                    format!("the proxy rejected the access key “{label}” for the {what}")
                }
                None => format!("the proxy rejected the client API key for the {what}"),
            },
            Some(match label {
                Some(_) => "Replace this access key with one from `access.api-keys` or \
                            `client-keys`, or remove it from the profile"
                    .into(),
                None => {
                    "Replace the API key on this profile with one from `access.api-keys`".into()
                }
            }),
        ),
        StatusCode::NOT_FOUND => ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Warning,
            "client_route_absent",
            match label {
                Some(label) => format!("{what} returned 404 for the access key “{label}”"),
                None => format!("{what} returned 404"),
            },
            Some("Check that the base URL points at the CLIProxyAPI listener root".into()),
        ),
        status => ProxyDiagnostic::new(
            ProxyDiagnosticLevel::Warning,
            "client_route_status",
            match label {
                Some(label) => {
                    format!("{what} returned HTTP {status} for the access key “{label}”")
                }
                None => format!("{what} returned HTTP {status}"),
            },
            Some("Retry; if this persists, check the proxy's logs".into()),
        ),
    }
}

fn read_capability_headers(headers: &HeaderMap, capabilities: &mut ProxyCapabilities) {
    capabilities.version = header(headers, "x-cpa-version");
    capabilities.commit = header(headers, "x-cpa-commit");
    capabilities.build_date = header(headers, "x-cpa-build-date");
    capabilities.plugin_support = header(headers, "x-cpa-support-plugin").as_deref() == Some("1");
}

fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn client_get(
    http: &Client,
    url: &str,
    secret: Option<&str>,
    header: Option<(&'static str, &'static str)>,
) -> reqwest::Result<Response> {
    let mut request = http.get(url).timeout(PROBE_TIMEOUT);
    if let Some((name, value)) = header {
        request = request.header(name, value);
    }
    if let Some(key) = secret {
        request = request.header(AUTHORIZATION, bearer(key));
    }
    request.send().await
}

fn bearer(key: &str) -> HeaderValue {
    let mut value = HeaderValue::from_str(&format!("Bearer {key}")).unwrap_or_else(|_| {
        // A key with characters that cannot be a header value is unusable; the
        // request will be rejected upstream and no key is echoed.
        HeaderValue::from_static("Bearer")
    });
    value.set_sensitive(true);
    value
}

enum Status {
    Ok(Response),
    Rejected,
    Absent,
}

async fn get_status(http: &Client, url: &str, key: &str) -> Result<Status, ()> {
    let response = http
        .get(url)
        .timeout(PROBE_TIMEOUT)
        .header(AUTHORIZATION, bearer(key))
        .send()
        .await
        .map_err(|_| ())?;
    Ok(classify(response))
}

async fn post_status(http: &Client, url: &str, key: &str) -> Result<Status, ()> {
    let response = http
        .post(url)
        .timeout(PROBE_TIMEOUT)
        .header(AUTHORIZATION, bearer(key))
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|_| ())?;
    Ok(classify(response))
}

fn classify(response: Response) -> Status {
    match response.status() {
        StatusCode::NOT_FOUND => Status::Absent,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Status::Rejected,
        _ => Status::Ok(response),
    }
}
