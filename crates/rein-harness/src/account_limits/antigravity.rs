//! How much is left on the Google account Antigravity is signed in to
//! (ADR-065), and the quota mapping the CLIProxyAPI reader shares.
//!
//! `agy` has no command for this, so the read follows T3 Code's: take the
//! sign-in `agy` saved in its profile and ask Cloud Code's quota API.
//!
//! - The profile is the one the adapter runs: `$REIN_AGY_APP_DATA_DIR` when
//!   set, else `<$REIN_AGY_GEMINI_DIR or ~/.gemini>/antigravity-cli`.
//! - `antigravity-acp/acp_token.json` (an OAuth client and refresh token) is
//!   refreshed for an access token. Without it, the CLI's own
//!   `antigravity-oauth-token` is used as is: it carries no OAuth client, so
//!   rein cannot renew it, and an expired one is reported as
//!   [`AccountLimitDetailCode::SignInExpired`] (any Antigravity turn renews
//!   it). The 1.5 CLI can keep its sign-in in the OS keyring instead; rein
//!   does not read the keyring and reports such a host as signed out.
//! - `retrieveUserQuotaSummary` is asked on both Cloud Code hosts at once
//!   (the daily host first for a personal sign-in, prod first for a business
//!   one) and the buckets merged, the first host's reading of a bucket
//!   winning. Every request ends by the read's own deadline
//!   ([`READ_BUDGET`]), so one host's quota is kept however long the other
//!   takes.
//!   Without summary buckets, the per-model quotas of `fetchAvailableModels`
//!   stand in. The sign-in method is the CLI token's `auth_method`; for
//!   `acp_token.json`, its own `auth_method` when it has one, else the CLI
//!   token's beside it, else personal.
//! - The account is named by its Google account on every path: Google's
//!   `userinfo` id is fingerprinted (the key the CLIProxyAPI reader uses too,
//!   so the account is listed once), with the email key as an alias. Only
//!   when `userinfo` cannot be read (an expired sign-in, a failed or slow
//!   call) does the email name it. `userinfo` is asked beside the quota
//!   calls with [`IDENTITY_BUDGET`] of its own, so it never costs the
//!   reading. Neither the token nor a response body is ever logged or
//!   returned.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rein_protocol::{
    AccountLimit, AccountLimitDetailCode, AccountLimitState, HarnessKind, LimitWindow,
    LimitWindowKind,
};
use serde_json::{Value, json};

use super::identity::{email_identity, google_account_identity, sha256_hex};
use crate::HarnessError;

/// Cloud Code's daily host, where consumer tiers are metered.
pub const DAILY_ENDPOINT: &str = "https://daily-cloudcode-pa.googleapis.com";
/// Cloud Code's prod host, where GCP-terms tiers are metered.
pub const PROD_ENDPOINT: &str = "https://cloudcode-pa.googleapis.com";
/// Google's OAuth token endpoint.
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// Google's userinfo endpoint.
pub const USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v2/userinfo";

/// One request's budget.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// The read's own deadline: every request ends by it, and whatever usable
/// quota arrived before it is kept.
pub const READ_BUDGET: Duration = Duration::from_secs(25);
/// A backstop over the whole read, past [`READ_BUDGET`].
pub const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// The `userinfo` call's budget; it runs beside the quota calls.
pub const IDENTITY_BUDGET: Duration = Duration::from_secs(5);

/// The account's provider name.
pub const PROVIDER: &str = "antigravity";

/// A saved access token closer than this to its expiry counts as expired.
const EXPIRY_MARGIN: chrono::Duration = chrono::Duration::seconds(60);

const FIVE_HOURS: u32 = 5 * 60;
const ONE_WEEK: u32 = 7 * 24 * 60;

/// The user agent Cloud Code's quota API expects, in the Node platform and
/// architecture names the Antigravity hub sends.
pub fn user_agent() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    };
    format!("antigravity/hub/2.24.0 (aidev_client; os_type={os}; arch={arch}; cl=963137146)")
}

/// Where the read sends its requests; tests point these at a fake.
#[derive(Clone, Debug)]
pub struct Endpoints {
    /// The OAuth token endpoint.
    pub token: String,
    /// Google's userinfo endpoint.
    pub userinfo: String,
    /// The daily Cloud Code host.
    pub daily: String,
    /// The prod Cloud Code host.
    pub prod: String,
    /// How long `userinfo` may take.
    pub identity_budget: Duration,
    /// The read's deadline, from its start.
    pub read_budget: Duration,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            token: TOKEN_URL.into(),
            userinfo: USERINFO_URL.into(),
            daily: DAILY_ENDPOINT.into(),
            prod: PROD_ENDPOINT.into(),
            identity_budget: IDENTITY_BUDGET,
            read_budget: READ_BUDGET,
        }
    }
}

/// The profile folder the adapter runs `agy` with.
pub fn profile_dir(
    lookup: impl Fn(&str) -> Option<String>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    let set = |name: &str| {
        lookup(name)
            .map(|value| value.trim().to_owned())
            .filter(|v| !v.is_empty())
    };
    if let Some(dir) = set(crate::antigravity::ENV_APP_DATA_DIR) {
        return Some(PathBuf::from(dir));
    }
    let gemini = match set(crate::antigravity::ENV_GEMINI_DIR) {
        Some(dir) => PathBuf::from(dir),
        None => home?.join(".gemini"),
    };
    Some(gemini.join("antigravity-cli"))
}

/// A sign-in `agy` saved.
#[derive(Clone, Debug, PartialEq, Eq)]
enum SavedSignIn {
    /// `acp_token.json`: refreshable.
    Refreshable {
        client_id: String,
        client_secret: String,
        refresh_token: String,
        project_id: Option<String>,
        /// A business sign-in, from the token's or the CLI's `auth_method`.
        business: bool,
    },
    /// The CLI's own token: used until it expires.
    Cli {
        access_token: String,
        expiry: Option<DateTime<Utc>>,
        email: Option<String>,
        business: bool,
    },
}

/// Finds the sign-in in `profile`. A file that is there but unreadable is
/// an error, never a silent "signed out".
async fn saved_sign_in(profile: &Path) -> Result<Option<SavedSignIn>, String> {
    let acp = profile.join("antigravity-acp").join("acp_token.json");
    if let Some(text) = read_optional(&acp).await? {
        let value: Value = serde_json::from_str(&text)
            .map_err(|_| "Antigravity's saved sign-in could not be read".to_owned())?;
        let field = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let (Some(client_id), Some(client_secret), Some(refresh_token)) = (
            field("client_id"),
            field("client_secret"),
            field("refresh_token"),
        ) else {
            return Err("Antigravity's saved sign-in is incomplete".into());
        };
        let business = match field("auth_method") {
            Some(method) => is_business(&method),
            None => cli_business(profile).await,
        };
        return Ok(Some(SavedSignIn::Refreshable {
            client_id,
            client_secret,
            refresh_token,
            project_id: field("project_id"),
            business,
        }));
    }
    for cli in cli_token_paths(profile) {
        if let Some(text) = read_optional(&cli).await? {
            return parse_cli_token(&text)
                .map(Some)
                .ok_or_else(|| "Antigravity's saved sign-in could not be read".to_owned());
        }
    }
    Ok(None)
}

/// Where the CLI keeps its own token, newest layout first.
fn cli_token_paths(profile: &Path) -> [PathBuf; 2] {
    [
        profile
            .join("antigravity-acp")
            .join("antigravity-oauth-token"),
        profile.join("antigravity-oauth-token"),
    ]
}

/// Whether the CLI token beside `acp_token.json` names a business sign-in;
/// `false` (personal) when there is none or it cannot be read.
async fn cli_business(profile: &Path) -> bool {
    for path in cli_token_paths(profile) {
        if let Ok(Some(text)) = read_optional(&path).await {
            return serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|value| {
                    value
                        .get("auth_method")
                        .and_then(Value::as_str)
                        .map(is_business)
                })
                .unwrap_or(false);
        }
    }
    false
}

/// Whether an `auth_method` (`oauth-business`, `consumer`, …) is a
/// business sign-in, metered on the prod host.
fn is_business(method: &str) -> bool {
    let method = method.to_ascii_lowercase();
    ["business", "enterprise", "workspace"]
        .iter()
        .any(|word| method.contains(word))
}

async fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("Antigravity's saved sign-in could not be read".into()),
    }
}

/// `{"auth_method", "id_token_email", "token":{"access_token","expiry",…}}`.
fn parse_cli_token(text: &str) -> Option<SavedSignIn> {
    let value: Value = serde_json::from_str(text).ok()?;
    let token = value.get("token")?;
    let access_token = token
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())?
        .to_owned();
    let expiry = token
        .get("expiry")
        .and_then(Value::as_str)
        .and_then(|time| DateTime::parse_from_rfc3339(time.trim()).ok())
        .map(|time| time.with_timezone(&Utc));
    let email = value
        .get("id_token_email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .map(str::to_owned);
    let business = value
        .get("auth_method")
        .and_then(Value::as_str)
        .is_some_and(is_business);
    Some(SavedSignIn::Cli {
        access_token,
        expiry,
        email,
        business,
    })
}

/// A refreshed access token, kept until shortly before it expires.
struct CachedToken {
    fingerprint: String,
    access_token: String,
    expires_at: DateTime<Utc>,
}

static TOKEN_CACHE: Mutex<Option<CachedToken>> = Mutex::new(None);

/// Reads the Antigravity account's limits from `profile`.
///
/// Every outcome is an account: signed out, no plan limits (an API key),
/// an expired sign-in, a failed read, or the windows.
pub async fn read_antigravity(
    profile: &Path,
    api_key: bool,
    http: &reqwest::Client,
    endpoints: &Endpoints,
    now: DateTime<Utc>,
) -> Result<AccountLimit, HarnessError> {
    match tokio::time::timeout(
        READ_TIMEOUT,
        read_inner(profile, api_key, http, endpoints, now),
    )
    .await
    {
        Ok(account) => Ok(account),
        Err(_) => Ok(AccountLimit {
            state: AccountLimitState::Error,
            detail: Some(format!(
                "Antigravity did not report its quota within {}s",
                READ_TIMEOUT.as_secs()
            )),
            ..base(now)
        }),
    }
}

async fn read_inner(
    profile: &Path,
    api_key: bool,
    http: &reqwest::Client,
    endpoints: &Endpoints,
    now: DateTime<Utc>,
) -> AccountLimit {
    // Every request ends by this, so the quota that arrived before it is
    // never lost to a slower one.
    let deadline = tokio::time::Instant::now() + endpoints.read_budget;
    let mut account = base(now);
    let sign_in = match saved_sign_in(profile).await {
        Ok(Some(sign_in)) => sign_in,
        Ok(None) if api_key => {
            account.state = AccountLimitState::NoPlanLimits;
            account.detail = Some("signed in with a Gemini API key".into());
            return account;
        }
        Ok(None) => {
            account.state = AccountLimitState::SignedOut;
            return account;
        }
        Err(detail) => {
            account.state = AccountLimitState::Error;
            account.detail = Some(detail);
            return account;
        }
    };
    let (access_token, project, business, email) = match sign_in {
        SavedSignIn::Cli {
            access_token,
            expiry,
            email,
            business,
        } => {
            account.label.clone_from(&email);
            // Until `userinfo` names the Google account; an expired token
            // cannot ask it.
            account.identity = email
                .as_deref()
                .and_then(|email| email_identity(PROVIDER, email));
            if !expiry.is_some_and(|expiry| expiry > now + EXPIRY_MARGIN) {
                account.state = AccountLimitState::Error;
                account.detail_code = Some(AccountLimitDetailCode::SignInExpired);
                account.detail = Some(
                    "Antigravity's saved sign-in has expired; run an Antigravity turn to renew it"
                        .into(),
                );
                return account;
            }
            (access_token, None, business, email)
        }
        SavedSignIn::Refreshable {
            client_id,
            client_secret,
            refresh_token,
            project_id,
            business,
        } => {
            let refresh = refreshed_token(
                http,
                endpoints,
                &client_id,
                &client_secret,
                &refresh_token,
                project_id.as_deref(),
                now,
            );
            let token = match tokio::time::timeout_at(deadline, refresh)
                .await
                .unwrap_or_else(|_| {
                    Err("renewing Antigravity's sign-in did not finish in time".into())
                }) {
                Ok(token) => token,
                Err(detail) => {
                    account.state = AccountLimitState::Error;
                    account.detail = Some(detail);
                    return account;
                }
            };
            (token, project_id, business, None)
        }
    };
    let hosts = if business {
        [endpoints.prod.as_str(), endpoints.daily.as_str()]
    } else {
        [endpoints.daily.as_str(), endpoints.prod.as_str()]
    };
    let body = match &project {
        Some(project) => json!({ "project": project }),
        None => json!({}),
    };
    // Who the account is, beside the quota calls and on a budget of its
    // own: a slow `userinfo` never costs the reading.
    let identity = async {
        let request = http.get(&endpoints.userinfo).bearer_auth(&access_token);
        tokio::time::timeout(endpoints.identity_budget, get_json(request, deadline))
            .await
            .ok()
            .and_then(Result::ok)
    };
    let quota = async {
        let mut failure = None;
        let mut windows: Vec<LimitWindow> = Vec::new();
        for (operation, summary) in [
            ("retrieveUserQuotaSummary", true),
            ("fetchAvailableModels", false),
        ] {
            let requests = hosts.iter().map(|host| {
                let requested_at = Utc::now();
                let request = http
                    .post(format!("{host}/v1internal:{operation}"))
                    .bearer_auth(&access_token)
                    .header(reqwest::header::USER_AGENT, user_agent())
                    .json(&body);
                async move { (get_json(request, deadline).await, requested_at) }
            });
            for (reply, requested_at) in futures::future::join_all(requests).await {
                match reply {
                    Ok(reply) => {
                        let found = if summary {
                            summary_windows(&reply, requested_at)
                        } else {
                            model_windows(&reply)
                        };
                        for window in found {
                            if !windows.iter().any(|seen| seen.id == window.id) {
                                windows.push(window);
                            }
                        }
                    }
                    Err(detail) => failure = failure.or(Some(detail)),
                }
            }
            if !windows.is_empty() {
                break;
            }
        }
        (windows, failure)
    };
    let (info, (windows, failure)) = futures::join!(identity, quota);
    let email = email.or_else(|| {
        info.as_ref()
            .and_then(|info| info.get("email"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|email| !email.is_empty())
            .map(str::to_owned)
    });
    account.label.clone_from(&email);
    let email_key = email
        .as_deref()
        .and_then(|email| email_identity(PROVIDER, email));
    let google = info
        .as_ref()
        .and_then(|info| info.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(google_account_identity);
    match google {
        // The email stays an alias, so a reading that only knows it (an
        // expired sign-in elsewhere) still pools with this one.
        Some(google) => {
            account.identity = Some(google);
            account.aliases = email_key.into_iter().collect();
        }
        None => account.identity = email_key,
    }
    if windows.is_empty() {
        account.state = AccountLimitState::Error;
        account.detail = Some(
            failure.unwrap_or_else(|| "Antigravity did not return usable quota information".into()),
        );
        return account;
    }
    account.windows = windows;
    account
}

/// An access token from `acp_token.json`'s refresh token, cached per
/// sign-in until a minute before it expires.
async fn refreshed_token(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
    project: Option<&str>,
    now: DateTime<Utc>,
) -> Result<String, String> {
    let fingerprint = sha256_hex(
        format!(
            "{client_id}\0{refresh_token}\0{}",
            project.unwrap_or_default()
        )
        .as_bytes(),
    );
    {
        let cache = TOKEN_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = cache.as_ref()
            && cached.fingerprint == fingerprint
            && cached.expires_at > now + EXPIRY_MARGIN
        {
            return Ok(cached.access_token.clone());
        }
    }
    let reply = get_json_unbounded(http.post(&endpoints.token).form(&[
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("refresh_token", refresh_token),
        ("grant_type", "refresh_token"),
    ]))
    .await
    .map_err(|detail| format!("renewing Antigravity's sign-in failed: {detail}"))?;
    let access_token = reply
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Google sent no access token".to_owned())?
        .to_owned();
    let expires_in = reply
        .get("expires_in")
        .and_then(Value::as_i64)
        .filter(|seconds| *seconds > 0)
        .ok_or_else(|| "Google sent no token lifetime".to_owned())?;
    *TOKEN_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(CachedToken {
        fingerprint,
        access_token: access_token.clone(),
        expires_at: now + chrono::Duration::seconds(expires_in),
    });
    Ok(access_token)
}

/// Sends `request` under [`REQUEST_TIMEOUT`], ending by `deadline`, and
/// parses a 2xx JSON body. The error names only the HTTP status.
async fn get_json(
    request: reqwest::RequestBuilder,
    deadline: tokio::time::Instant,
) -> Result<Value, String> {
    let late = || "Antigravity's quota service did not answer in time".to_owned();
    tokio::time::timeout_at(deadline, get_json_unbounded(request))
        .await
        .unwrap_or_else(|_| Err(late()))
}

async fn get_json_unbounded(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = request
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "Antigravity's quota service did not answer in time".to_owned()
            } else {
                "could not reach Antigravity's quota service".to_owned()
            }
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "Antigravity's quota service answered HTTP {}",
            status.as_u16()
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|_| "Antigravity's quota reply was cut short".to_owned())?;
    serde_json::from_str(&text).map_err(|_| "Antigravity sent a reply rein could not read".into())
}

/// The account before a read.
fn base(now: DateTime<Utc>) -> AccountLimit {
    AccountLimit {
        id: PROVIDER.into(),
        provider: PROVIDER.into(),
        harness: Some(HarnessKind::Antigravity),
        state: AccountLimitState::Ok,
        checked_at: now,
        ..AccountLimit::default()
    }
}

/// The quota family a bucket belongs to. Argon and Carbon are metered apart
/// from the default Gemini buckets; `3p-` buckets are the Claude and GPT
/// models, which share one allowance.
fn bucket_family(bucket_id: &str, group: Option<&str>) -> String {
    let group = group.map(str::trim).filter(|group| !group.is_empty());
    if bucket_id.starts_with("gemini-argon-") {
        group.unwrap_or("Gemini Argon").into()
    } else if bucket_id.starts_with("gemini-carbon-") {
        group.unwrap_or("Gemini Carbon").into()
    } else if bucket_id.starts_with("gemini-") {
        "Gemini".into()
    } else if bucket_id.starts_with("3p-") {
        "Claude & GPT (shared)".into()
    } else {
        group.unwrap_or(bucket_id).into()
    }
}

/// Windows from a `retrieveUserQuotaSummary` reply requested at
/// `requested_at`.
///
/// Each enabled bucket with a `remainingFraction` is a window with the
/// bucket id as its id. A `5h` bucket is a session window and a `weekly`
/// one a weekly window, both labelled with their family ("Gemini", "Claude &
/// GPT (shared)") for the client to pair with the span; any other bucket is
/// labelled "family · name". An untouched bucket reports a rolling
/// full-window reset, which is no reset at all, so it is dropped.
pub fn summary_windows(reply: &Value, requested_at: DateTime<Utc>) -> Vec<LimitWindow> {
    let groups: Vec<(Option<&str>, &Vec<Value>)> = reply
        .get("groups")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|group| {
            let buckets = group.get("buckets").and_then(Value::as_array)?;
            Some((group.get("displayName").and_then(Value::as_str), buckets))
        })
        .filter(|(_, buckets)| !buckets.is_empty())
        .collect();
    let groups = if groups.is_empty() {
        reply
            .get("buckets")
            .and_then(Value::as_array)
            .map(|buckets| vec![(None, buckets)])
            .unwrap_or_default()
    } else {
        groups
    };
    let mut windows: Vec<LimitWindow> = Vec::new();
    for (group, buckets) in groups {
        for bucket in buckets {
            if bucket.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let Some(bucket_id) = bucket
                .get("bucketId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            let Some(remaining) = remaining_fraction(bucket) else {
                continue;
            };
            let family = bucket_family(bucket_id, group);
            let span = bucket
                .get("window")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let (kind, minutes, label) = match span {
                "5h" => (LimitWindowKind::Session, Some(FIVE_HOURS), family),
                "weekly" => (LimitWindowKind::Weekly, Some(ONE_WEEK), family),
                _ => {
                    let name = bucket
                        .get("displayName")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .unwrap_or("Quota");
                    (LimitWindowKind::Other, None, format!("{family} · {name}"))
                }
            };
            let mut resets_at = reset_time(bucket);
            let untouched = remaining == 1.0
                && bucket.get("description").is_none()
                && minutes.is_some_and(|minutes| {
                    resets_at.is_some_and(|reset| {
                        let full = requested_at + chrono::Duration::minutes(i64::from(minutes));
                        (reset - full).num_seconds().abs() <= 60
                    })
                });
            if untouched {
                resets_at = None;
            }
            let window = LimitWindow {
                id: bucket_id.into(),
                kind,
                label: Some(label),
                used_percent: Some((1.0 - remaining) * 100.0),
                window_minutes: minutes,
                resets_at,
                ..LimitWindow::default()
            };
            match windows.iter_mut().find(|seen| seen.id == window.id) {
                Some(seen) => *seen = window,
                None => windows.push(window),
            }
        }
    }
    windows
}

/// Windows from a `fetchAvailableModels` reply, for older accounts without
/// a quota summary: one per model family ("Gemini", "Claude", "GPT") and
/// kind, the most used model's reading winning. No reset cadence is
/// invented for the plain quota.
pub fn model_windows(reply: &Value) -> Vec<LimitWindow> {
    let Some(models) = reply.get("models").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut windows: Vec<LimitWindow> = Vec::new();
    for (model_id, model) in models {
        let provider = model
            .get("modelProvider")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let family = if provider == "MODEL_PROVIDER_GOOGLE" || model_id.starts_with("gemini-") {
            "Gemini"
        } else if provider == "MODEL_PROVIDER_ANTHROPIC" || model_id.starts_with("claude-") {
            "Claude"
        } else if provider == "MODEL_PROVIDER_OPENAI" || model_id.starts_with("gpt-") {
            "GPT"
        } else {
            continue;
        };
        for (suffix, field) in [("quota", "quotaInfo"), ("weekly", "weeklyQuotaInfo")] {
            let Some(quota) = model.get(field) else {
                continue;
            };
            let Some(remaining) = remaining_fraction(quota) else {
                continue;
            };
            let weekly = suffix == "weekly";
            let window = LimitWindow {
                id: format!("{}-{suffix}", family.to_ascii_lowercase()),
                kind: if weekly {
                    LimitWindowKind::Weekly
                } else {
                    LimitWindowKind::Other
                },
                label: Some(if weekly {
                    family.to_owned()
                } else {
                    format!("{family} · Reported quota")
                }),
                used_percent: Some((1.0 - remaining) * 100.0),
                window_minutes: weekly.then_some(ONE_WEEK),
                resets_at: reset_time(quota),
                ..LimitWindow::default()
            };
            match windows.iter_mut().find(|seen| seen.id == window.id) {
                Some(seen) if seen.used_percent < window.used_percent => *seen = window,
                Some(_) => {}
                None => windows.push(window),
            }
        }
    }
    windows
}

fn remaining_fraction(value: &Value) -> Option<f64> {
    value
        .get("remainingFraction")
        .or_else(|| value.get("remaining_fraction"))
        .and_then(Value::as_f64)
        .filter(|fraction| fraction.is_finite())
        .map(|fraction| fraction.clamp(0.0, 1.0))
}

fn reset_time(value: &Value) -> Option<DateTime<Utc>> {
    value
        .get("resetTime")
        .or_else(|| value.get("reset_time"))
        .and_then(Value::as_str)
        .and_then(|time| DateTime::parse_from_rfc3339(time.trim()).ok())
        .map(|time| time.with_timezone(&Utc))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use wiremock::matchers::{body_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 2, 12, 0, 0)
            .single()
            .expect("time")
    }

    fn email() -> String {
        format!("{}@{}", "someone", "example.test")
    }

    /// A token-shaped value built at runtime.
    fn token(name: &str) -> String {
        ["ya29", name, "0123456789"].join(".")
    }

    fn cli_token(expiry: DateTime<Utc>, method: &str) -> String {
        json!({
            "auth_method": method,
            "id_token_email": email(),
            "token": {
                "access_token": token("access"),
                "refresh_token": token("refresh"),
                "token_type": "Bearer",
                "expiry": expiry.to_rfc3339(),
                "expires_in": 3599,
            },
        })
        .to_string()
    }

    fn endpoints(server: &MockServer) -> Endpoints {
        Endpoints {
            token: format!("{}/token", server.uri()),
            userinfo: format!("{}/userinfo", server.uri()),
            daily: format!("{}/daily", server.uri()),
            prod: format!("{}/prod", server.uri()),
            identity_budget: IDENTITY_BUDGET,
            read_budget: READ_BUDGET,
        }
    }

    fn summary() -> Value {
        json!({"groups": [
            {"displayName": "Gemini models", "buckets": [
                {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.75,
                 "resetTime": "2026-12-02T14:00:00Z", "description": "used"},
                {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 1.0,
                 "resetTime": "2026-12-09T12:00:10Z"},
            ]},
            {"displayName": "Partner models", "buckets": [
                {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.1,
                 "resetTime": "2026-12-02T13:00:00Z"},
                {"bucketId": "3p-off", "window": "5h", "remainingFraction": 0.5, "disabled": true},
            ]},
            {"displayName": "Gemini Argon", "buckets": [
                {"bucketId": "gemini-argon-daily", "window": "daily", "remainingFraction": 0.5,
                 "displayName": "Daily"},
            ]},
        ]})
    }

    #[test]
    fn the_user_agent_uses_the_hub_platform_names() {
        let agent = user_agent();
        assert!(agent.starts_with("antigravity/hub/"));
        assert!(!agent.contains("os_type=macos") && !agent.contains("arch=x86_64"));
    }

    #[test]
    fn the_profile_is_the_one_the_adapter_runs() {
        let home = Some(PathBuf::from("/home/someone"));
        assert_eq!(
            profile_dir(|_| None, home.clone()),
            Some(PathBuf::from("/home/someone/.gemini/antigravity-cli"))
        );
        assert_eq!(
            profile_dir(
                |name| (name == crate::antigravity::ENV_GEMINI_DIR).then(|| "/g".to_owned()),
                home.clone()
            ),
            Some(PathBuf::from("/g/antigravity-cli"))
        );
        assert_eq!(
            profile_dir(
                |name| (name == crate::antigravity::ENV_APP_DATA_DIR).then(|| "/p".to_owned()),
                home
            ),
            Some(PathBuf::from("/p"))
        );
    }

    #[test]
    fn summary_buckets_become_family_windows() {
        let windows = summary_windows(&summary(), now());
        let ids: Vec<&str> = windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(
            ids,
            ["gemini-5h", "gemini-weekly", "3p-5h", "gemini-argon-daily"]
        );
        assert_eq!(windows[0].kind, LimitWindowKind::Session);
        assert_eq!(windows[0].label.as_deref(), Some("Gemini"));
        assert_eq!(windows[0].used_percent, Some(25.0));
        assert_eq!(windows[0].window_minutes, Some(300));
        // Untouched: a full-window rolling reset is no reset.
        assert_eq!(windows[1].kind, LimitWindowKind::Weekly);
        assert_eq!(windows[1].resets_at, None);
        assert_eq!(windows[2].label.as_deref(), Some("Claude & GPT (shared)"));
        assert_eq!(windows[3].kind, LimitWindowKind::Other);
        assert_eq!(windows[3].label.as_deref(), Some("Gemini Argon · Daily"));
        // Top-level buckets stand in when no group has any.
        let flat = json!({"groups": [], "buckets": [
            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.5}
        ]});
        assert_eq!(summary_windows(&flat, now()).len(), 1);
    }

    #[test]
    fn model_quotas_keep_the_most_used_model_per_family() {
        let reply = json!({"models": {
            "gemini-a": {"quotaInfo": {"remainingFraction": 0.9}},
            "gemini-b": {"quotaInfo": {"remainingFraction": 0.4},
                         "weeklyQuotaInfo": {"remainingFraction": 0.8,
                                             "resetTime": "2026-12-05T00:00:00Z"}},
            "claude-x": {"modelProvider": "MODEL_PROVIDER_ANTHROPIC",
                         "quotaInfo": {"remainingFraction": 1.0}},
            "other": {"quotaInfo": {"remainingFraction": 0.0}},
        }});
        let windows = model_windows(&reply);
        let gemini = windows
            .iter()
            .find(|w| w.id == "gemini-quota")
            .expect("gemini");
        assert!((gemini.used_percent.expect("used") - 60.0).abs() < 1e-9);
        assert_eq!(gemini.window_minutes, None);
        let weekly = windows
            .iter()
            .find(|w| w.id == "gemini-weekly")
            .expect("weekly");
        assert_eq!(weekly.kind, LimitWindowKind::Weekly);
        assert!(windows.iter().any(|w| w.id == "claude-quota"));
        assert_eq!(windows.len(), 3);
    }

    #[tokio::test]
    async fn no_saved_sign_in_is_signed_out_or_an_api_key() {
        let dir = tempfile::tempdir().expect("dir");
        let http = reqwest::Client::new();
        let unused = Endpoints::default();
        let account = read_antigravity(dir.path(), false, &http, &unused, now())
            .await
            .expect("account");
        assert_eq!(account.state, AccountLimitState::SignedOut);
        let account = read_antigravity(dir.path(), true, &http, &unused, now())
            .await
            .expect("account");
        assert_eq!(account.state, AccountLimitState::NoPlanLimits);
    }

    #[tokio::test]
    async fn an_expired_cli_sign_in_says_so_without_calling_anyone() {
        let dir = tempfile::tempdir().expect("dir");
        std::fs::write(
            dir.path().join("antigravity-oauth-token"),
            cli_token(now() - chrono::Duration::hours(2), "consumer"),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &Endpoints::default(),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(account.state, AccountLimitState::Error);
        assert_eq!(
            account.detail_code,
            Some(AccountLimitDetailCode::SignInExpired)
        );
        assert_eq!(account.label.as_deref(), Some(email().as_str()));
        assert_eq!(account.identity, email_identity("antigravity", &email()));
        // A token within a minute of expiry counts as expired too.
        std::fs::write(
            dir.path().join("antigravity-oauth-token"),
            cli_token(now() + chrono::Duration::seconds(30), "consumer"),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &Endpoints::default(),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(
            account.detail_code,
            Some(AccountLimitDetailCode::SignInExpired)
        );
    }

    #[tokio::test]
    async fn a_valid_cli_sign_in_reads_the_summary_from_both_hosts() {
        let server = MockServer::start().await;
        let access = token("access");
        Mock::given(method("POST"))
            .and(path("/daily/v1internal:retrieveUserQuotaSummary"))
            .and(header("authorization", format!("Bearer {access}").as_str()))
            .and(body_json(json!({})))
            .respond_with(ResponseTemplate::new(200).set_body_json(summary()))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/prod/v1internal:retrieveUserQuotaSummary"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"groups": [
                {"buckets": [
                    {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.0},
                    {"bucketId": "gemini-pro-weekly", "window": "weekly", "remainingFraction": 0.5},
                ]}
            ]})))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/userinfo"))
            .and(header("authorization", format!("Bearer {access}").as_str()))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": "g-42"})))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::create_dir_all(dir.path().join("antigravity-acp")).expect("dir");
        std::fs::write(
            dir.path()
                .join("antigravity-acp")
                .join("antigravity-oauth-token"),
            cli_token(now() + chrono::Duration::hours(1), "consumer"),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints(&server),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
        let gemini = account
            .windows
            .iter()
            .find(|w| w.id == "gemini-5h")
            .expect("gemini");
        // The daily host is metered for a personal sign-in; its reading wins.
        assert_eq!(gemini.used_percent, Some(25.0));
        assert!(account.windows.iter().any(|w| w.id == "gemini-pro-weekly"));
        assert!(!format!("{account:?}").contains(&access));
        // Named by the Google account even though the token has an email, so
        // the proxy's credential for the same account pools with it.
        assert_eq!(account.identity, Some(google_account_identity("g-42")));
        assert_eq!(account.label.as_deref(), Some(email().as_str()));
        // The email key stays an alias, for a reading that only knows it.
        assert_eq!(
            account.aliases,
            email_identity(PROVIDER, &email())
                .into_iter()
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn a_slow_userinfo_never_costs_the_reading() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/daily/v1internal:retrieveUserQuotaSummary"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(600))
                    .set_body_json(summary()),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/prod/v1internal:retrieveUserQuotaSummary"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/userinfo"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(8))
                    .set_body_json(json!({"id": "g-42"})),
            )
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::create_dir_all(dir.path().join("antigravity-acp")).expect("dir");
        std::fs::write(
            dir.path()
                .join("antigravity-acp")
                .join("antigravity-oauth-token"),
            cli_token(now() + chrono::Duration::hours(1), "consumer"),
        )
        .expect("token");
        let endpoints = Endpoints {
            identity_budget: Duration::from_millis(300),
            ..endpoints(&server)
        };
        let started = std::time::Instant::now();
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints,
            now(),
        )
        .await
        .expect("account");
        // As long as the quota call, not the quota call plus userinfo.
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
        assert!(!account.windows.is_empty());
        assert_eq!(account.identity, email_identity(PROVIDER, &email()));
        assert!(account.aliases.is_empty());
    }

    #[tokio::test]
    async fn one_hosts_quota_is_kept_when_the_other_runs_past_the_deadline() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/daily/v1internal:retrieveUserQuotaSummary"))
            .respond_with(ResponseTemplate::new(200).set_body_json(summary()))
            .mount(&server)
            .await;
        // Prod answers long after the read's deadline.
        Mock::given(method("POST"))
            .and(path("/prod/v1internal:retrieveUserQuotaSummary"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(8))
                    .set_body_json(summary()),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/userinfo"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": "g-42"})))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::create_dir_all(dir.path().join("antigravity-acp")).expect("dir");
        std::fs::write(
            dir.path()
                .join("antigravity-acp")
                .join("antigravity-oauth-token"),
            cli_token(now() + chrono::Duration::hours(1), "consumer"),
        )
        .expect("token");
        let endpoints = Endpoints {
            read_budget: Duration::from_secs(1),
            ..endpoints(&server)
        };
        let started = std::time::Instant::now();
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints,
            now(),
        )
        .await
        .expect("account");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
        assert!(
            !account.windows.is_empty(),
            "the daily host's quota is kept"
        );
    }

    #[tokio::test]
    async fn a_business_refreshable_sign_in_reads_prod_first() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"access_token": token("business-access"), "expires_in": 3600}),
            ))
            .mount(&server)
            .await;
        for (host, remaining) in [("daily", 0.75), ("prod", 0.0)] {
            Mock::given(method("POST"))
                .and(path(format!("/{host}/v1internal:retrieveUserQuotaSummary")))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({"buckets": [
                    {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": remaining,
                     "description": "used"}
                ]})))
                .mount(&server)
                .await;
        }
        let dir = tempfile::tempdir().expect("dir");
        std::fs::create_dir_all(dir.path().join("antigravity-acp")).expect("dir");
        std::fs::write(
            dir.path().join("antigravity-acp").join("acp_token.json"),
            json!({
                "client_id": "client-business",
                "client_secret": token("secret"),
                "refresh_token": token("refresh-business"),
            })
            .to_string(),
        )
        .expect("token");
        // The CLI token beside it names the sign-in method.
        std::fs::write(
            dir.path()
                .join("antigravity-acp")
                .join("antigravity-oauth-token"),
            cli_token(now() - chrono::Duration::hours(1), "oauth-business"),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints(&server),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
        // Prod is metered for a business sign-in: its reading wins.
        assert_eq!(account.windows[0].used_percent, Some(100.0));
        // `userinfo` failed: no Google id, and no email to stand in.
        assert_eq!(account.identity, None);
    }

    #[tokio::test]
    async fn a_refreshable_sign_in_is_renewed_and_named_by_google() {
        let server = MockServer::start().await;
        let refreshed = token("refreshed");
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"access_token": refreshed, "expires_in": 3600})),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/userinfo"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": "1234567890"})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/daily/v1internal:retrieveUserQuotaSummary"))
            .and(body_json(json!({"project": "project-1"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"groups": []})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/prod/v1internal:retrieveUserQuotaSummary"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/daily/v1internal:fetchAvailableModels"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"models": {
                "gemini-a": {"quotaInfo": {"remainingFraction": 0.5}}
            }})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/prod/v1internal:fetchAvailableModels"))
            .respond_with(ResponseTemplate::new(403))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::create_dir_all(dir.path().join("antigravity-acp")).expect("dir");
        std::fs::write(
            dir.path().join("antigravity-acp").join("acp_token.json"),
            json!({
                "client_id": "client-1",
                "client_secret": token("secret"),
                "refresh_token": token("refresh-acp"),
                "project_id": "project-1",
            })
            .to_string(),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints(&server),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
        assert_eq!(
            account.identity,
            Some(google_account_identity("1234567890"))
        );
        assert_eq!(account.windows.len(), 1);
        assert_eq!(account.windows[0].id, "gemini-quota");
    }

    #[tokio::test]
    async fn a_failed_quota_read_names_only_the_status() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(401).set_body_string(token("leak")))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::write(
            dir.path().join("antigravity-oauth-token"),
            cli_token(now() + chrono::Duration::hours(1), "business"),
        )
        .expect("token");
        let account = read_antigravity(
            dir.path(),
            false,
            &reqwest::Client::new(),
            &endpoints(&server),
            now(),
        )
        .await
        .expect("account");
        assert_eq!(account.state, AccountLimitState::Error);
        assert_eq!(
            account.detail.as_deref(),
            Some("Antigravity's quota service answered HTTP 401")
        );
        assert!(!format!("{account:?}").contains("leak"));
        // `userinfo` failed: the email stands in for the Google account.
        assert_eq!(account.identity, email_identity("antigravity", &email()));
    }

    /// Reads this host's real Antigravity account. Run by hand with
    /// `--ignored --nocapture`; prints only the state and window shape.
    #[tokio::test]
    #[ignore = "reads the live Antigravity account"]
    async fn live_read() {
        let profile = profile_dir(
            |name| std::env::var(name).ok(),
            super::super::process_home(),
        )
        .expect("profile");
        let account = read_antigravity(
            &profile,
            false,
            &reqwest::Client::new(),
            &Endpoints::default(),
            Utc::now(),
        )
        .await
        .expect("account");
        println!(
            "state {:?}, code {:?}, detail {:?}, windows {:?}, identity set: {}",
            account.state,
            account.detail_code,
            account.detail,
            account
                .windows
                .iter()
                .map(|window| (window.id.clone(), window.used_percent))
                .collect::<Vec<_>>(),
            account.identity.is_some()
        );
    }
}
