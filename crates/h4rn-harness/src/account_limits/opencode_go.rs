//! How much is left on the OpenCode Go subscription OpenCode is signed in to
//! (ADR-064).
//!
//! OpenCode has no CLI command for this, so the read follows T3 Code's: find
//! the Go key where OpenCode keeps it and ask `opencode.ai` directly.
//!
//! Keys are tried in OpenCode's own order of precedence:
//!
//! 1. the credential rows in OpenCode 2's database
//!    (`<data>/opencode/opencode.db`, or `$OPENCODE_DB` relative to
//!    `<data>/opencode`, `:memory:` meaning none): the active `opencode`
//!    row, then the active `opencode-go` row. A row whose
//!    `metadata.server` is not `https://opencode.ai/console` belongs to a
//!    self-hosted console and is skipped. The database is opened read-only
//!    with a short busy timeout, so a running OpenCode is never blocked;
//! 2. `auth.json`'s `opencode-go` entry (`{"type":"api","key":…}`), from
//!    `$OPENCODE_AUTH_CONTENT` when set (which also hides the database, as
//!    it does for OpenCode), else `<data>/opencode/auth.json`;
//! 3. `$OPENCODE_API_KEY`.
//!
//! `<data>` is `$XDG_DATA_HOME`, else `~/.local/share`. A key answered with
//! 401 or 403 moves on to the next one. 403 on the last key is a Zen key
//! without a Go subscription: no plan limits. No key at all leaves OpenCode
//! Go out of the report. The key itself is only ever sent to `opencode.ai`;
//! the account is identified by a hash of it.

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use chrono::{DateTime, Utc};
use h4rn_protocol::{AccountLimit, AccountLimitState, HarnessKind, LimitWindow, LimitWindowKind};
use serde_json::Value;
use sqlx::ConnectOptions;
use sqlx::sqlite::SqliteConnectOptions;

use super::identity::opencode_go_identity;
use crate::HarnessError;

/// OpenCode Go's usage endpoint.
pub const USAGE_URL: &str = "https://opencode.ai/zen/go/v1/usage";

/// The whole read, key discovery included.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// The only console whose stored keys are OpenCode Go keys.
const CONSOLE: &str = "https://opencode.ai/console";

/// How long the database read waits on a writer.
const BUSY_TIMEOUT: Duration = Duration::from_millis(100);

/// What the account is called; it has no email.
const LABEL: &str = "OpenCode Go";

/// The account's provider name.
pub const PROVIDER: &str = "opencode-go";

const FIVE_HOURS: u32 = 5 * 60;
const ONE_WEEK: u32 = 7 * 24 * 60;

/// Where OpenCode keeps its credentials on this host.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OpencodeGoEnv {
    /// `$XDG_DATA_HOME`, else `~/.local/share`.
    pub data_home: PathBuf,
    /// `$OPENCODE_AUTH_CONTENT`.
    pub auth_content: Option<String>,
    /// `$OPENCODE_API_KEY`.
    pub api_key: Option<String>,
    /// `$OPENCODE_DB`.
    pub database: Option<String>,
}

impl OpencodeGoEnv {
    /// Reads the daemon's own environment, or `None` without a home folder.
    pub fn from_process() -> Option<Self> {
        Self::from_lookup(|name| std::env::var(name).ok(), super::process_home())
    }

    /// Builds the paths from `lookup` (an environment) and `home`.
    pub fn from_lookup(
        lookup: impl Fn(&str) -> Option<String>,
        home: Option<PathBuf>,
    ) -> Option<Self> {
        let set = |name: &str| lookup(name).filter(|value| !value.trim().is_empty());
        let data_home = match set("XDG_DATA_HOME") {
            Some(dir) => PathBuf::from(dir),
            None => home?.join(".local").join("share"),
        };
        Some(Self {
            data_home,
            auth_content: set("OPENCODE_AUTH_CONTENT"),
            api_key: set("OPENCODE_API_KEY"),
            database: set("OPENCODE_DB"),
        })
    }

    fn opencode_dir(&self) -> PathBuf {
        self.data_home.join("opencode")
    }

    /// The database to read, or `None` when OpenCode would not use one.
    fn database_path(&self) -> Option<PathBuf> {
        if self.auth_content.is_some() {
            return None;
        }
        let file = self.database.as_deref().unwrap_or("opencode.db");
        if file == ":memory:" {
            return None;
        }
        Some(self.opencode_dir().join(file))
    }
}

/// Every OpenCode Go key on this host, most authoritative first, without
/// duplicates.
pub async fn discover_keys(env: &OpencodeGoEnv) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    if let Some(path) = env.database_path() {
        for integration in ["opencode", "opencode-go"] {
            if let Some(key) = stored_key(&path, integration).await {
                keys.push(key);
            }
        }
    }
    let auth = match &env.auth_content {
        Some(content) => Some(content.clone()),
        None => tokio::fs::read_to_string(env.opencode_dir().join("auth.json"))
            .await
            .ok(),
    };
    let auth_key = auth
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .and_then(|auth| {
            let entry = auth.get("opencode-go")?;
            (entry.get("type").and_then(Value::as_str) == Some("api"))
                .then(|| entry.get("key").and_then(Value::as_str).map(str::to_owned))
                .flatten()
        });
    // A key in auth.json overrides the environment's, as in OpenCode.
    keys.extend(auth_key.or_else(|| env.api_key.clone()));
    let mut unique: Vec<String> = Vec::new();
    for key in keys {
        let key = key.trim().to_owned();
        if !key.is_empty() && !unique.contains(&key) {
            unique.push(key);
        }
    }
    unique
}

/// The active key stored for `integration`, read-only. Any failure (no
/// file, a locked or older database) is no key.
async fn stored_key(path: &Path, integration: &str) -> Option<String> {
    if !tokio::fs::try_exists(path).await.unwrap_or(false) {
        return None;
    }
    let options = SqliteConnectOptions::from_str("sqlite:")
        .ok()?
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(BUSY_TIMEOUT)
        .disable_statement_logging();
    let mut connection = match options.connect().await {
        Ok(connection) => connection,
        Err(_) => {
            tracing::debug!("could not open OpenCode's credential database");
            return None;
        }
    };
    // NULL-active rows predate the selection flag and still count.
    let row: Result<Option<(String,)>, _> = sqlx::query_as(
        "SELECT value FROM credential
         WHERE integration_id = ? AND active IS NOT 0
         ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
    )
    .bind(integration)
    .fetch_optional(&mut connection)
    .await;
    let _ = sqlx::Connection::close(connection).await;
    let value = match row {
        Ok(row) => row?.0,
        Err(_) => {
            tracing::debug!("could not read OpenCode's credential rows");
            return None;
        }
    };
    stored_go_key(&value)
}

/// The key in one stored credential, unless it is not an API key or belongs
/// to another console.
pub fn stored_go_key(value: &str) -> Option<String> {
    let stored: Value = serde_json::from_str(value).ok()?;
    if stored.get("type").and_then(Value::as_str) != Some("key") {
        return None;
    }
    if let Some(server) = stored
        .get("metadata")
        .and_then(|metadata| metadata.get("server"))
        .and_then(Value::as_str)
        && !is_console(server)
    {
        return None;
    }
    stored
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
}

/// Whether `server` names opencode.ai's own console (origin and path, any
/// trailing slashes).
fn is_console(server: &str) -> bool {
    match reqwest::Url::parse(server.trim()) {
        Ok(url) => {
            let origin = url.origin().ascii_serialization();
            format!("{origin}{}", url.path().trim_end_matches('/')) == CONSOLE
        }
        Err(_) => false,
    }
}

/// Reads OpenCode Go's limits with the first key that works.
///
/// `Err(Unsupported)` when there is no key, so the account is left out.
/// Every other outcome is an account, a failed read included.
pub async fn read_opencode_go(
    env: &OpencodeGoEnv,
    http: &reqwest::Client,
    url: &str,
) -> Result<AccountLimit, HarnessError> {
    match tokio::time::timeout(TIMEOUT, read_inner(env, http, url)).await {
        Ok(result) => result,
        Err(_) => Ok(AccountLimit {
            state: AccountLimitState::Error,
            detail: Some(format!(
                "OpenCode Go did not answer within {}s",
                TIMEOUT.as_secs()
            )),
            ..base(Utc::now())
        }),
    }
}

async fn read_inner(
    env: &OpencodeGoEnv,
    http: &reqwest::Client,
    url: &str,
) -> Result<AccountLimit, HarnessError> {
    let keys = discover_keys(env).await;
    if keys.is_empty() {
        return Err(HarnessError::Unsupported {
            harness: HarnessKind::Opencode,
            feature: "OpenCode Go limits without a Go key".into(),
        });
    }
    let mut last = None;
    for (index, key) in keys.iter().enumerate() {
        let response = http.get(url).bearer_auth(key).send().await;
        let mut account = base(Utc::now());
        account.identity = Some(opencode_go_identity(key));
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                account.state = AccountLimitState::Error;
                account.detail = Some(if error.is_timeout() {
                    "OpenCode Go did not answer in time".into()
                } else {
                    "could not reach OpenCode Go".into()
                });
                return Ok(account);
            }
        };
        let status = response.status();
        let rejected =
            status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN;
        if rejected && index + 1 < keys.len() {
            continue;
        }
        if status == reqwest::StatusCode::FORBIDDEN {
            // A valid Zen key can exist without a Go subscription.
            account.state = AccountLimitState::NoPlanLimits;
            account.detail = Some("the key has no OpenCode Go subscription".into());
            return Ok(account);
        }
        if !status.is_success() {
            account.state = AccountLimitState::Error;
            account.detail = Some(format!("OpenCode Go answered HTTP {}", status.as_u16()));
            if rejected {
                // A new key fixes it, not a retry.
                account.detail_code = Some(h4rn_protocol::AccountLimitDetailCode::KeyRejected);
            }
            last = Some(account);
            break;
        }
        let body = response.text().await.unwrap_or_default();
        match serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|body| opencode_go_windows(&body))
        {
            Some(windows) => account.windows = windows,
            None => {
                account.state = AccountLimitState::Error;
                account.detail = Some("OpenCode Go sent usage h4rn could not read".into());
            }
        }
        return Ok(account);
    }
    Ok(last.unwrap_or_else(|| base(Utc::now())))
}

/// The account before a read.
fn base(now: DateTime<Utc>) -> AccountLimit {
    AccountLimit {
        id: PROVIDER.into(),
        provider: PROVIDER.into(),
        harness: Some(HarnessKind::Opencode),
        label: Some(LABEL.into()),
        state: AccountLimitState::Ok,
        checked_at: now,
        ..AccountLimit::default()
    }
}

/// The three windows of `{usage:{rolling, weekly, monthly}}`, each
/// `{percent, resetsAt}`; `None` unless all three are there.
pub fn opencode_go_windows(body: &Value) -> Option<Vec<LimitWindow>> {
    let usage = body.get("usage")?;
    let window = |name: &str| -> Option<(f64, DateTime<Utc>)> {
        let window = usage.get(name)?;
        let percent = window
            .get("percent")?
            .as_f64()
            .filter(|value| value.is_finite())?;
        let resets = window.get("resetsAt")?.as_str()?;
        let resets = DateTime::parse_from_rfc3339(resets.trim()).ok()?;
        Some((percent, resets.with_timezone(&Utc)))
    };
    let shapes = [
        (
            "rolling",
            "go_rolling",
            LimitWindowKind::Session,
            Some(FIVE_HOURS),
        ),
        (
            "weekly",
            "go_weekly",
            LimitWindowKind::Weekly,
            Some(ONE_WEEK),
        ),
        ("monthly", "go_monthly", LimitWindowKind::Monthly, None),
    ];
    let mut windows = Vec::with_capacity(shapes.len());
    for (name, id, kind, minutes) in shapes {
        let (percent, resets_at) = window(name)?;
        windows.push(LimitWindow {
            id: id.into(),
            kind,
            used_percent: Some(percent.clamp(0.0, 100.0)),
            window_minutes: minutes,
            resets_at: Some(resets_at),
            ..LimitWindow::default()
        });
    }
    Some(windows)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::json;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

    use super::*;

    /// A key-shaped value built at runtime.
    fn key(name: &str) -> String {
        ["sk", name, "0123456789abcdef"].join("-")
    }

    fn usage_body() -> Value {
        json!({"usage": {
            "rolling": {"percent": 12.5, "resetsAt": "2026-12-02T05:00:00Z"},
            "weekly": {"percent": 40, "resetsAt": "2026-12-07T00:00:00Z"},
            "monthly": {"percent": 101, "resetsAt": "2027-01-01T00:00:00Z"},
        }})
    }

    fn env_in(dir: &Path) -> OpencodeGoEnv {
        OpencodeGoEnv {
            data_home: dir.to_path_buf(),
            ..OpencodeGoEnv::default()
        }
    }

    async fn write_database(dir: &Path, rows: &[(i64, &str, Option<i64>, i64, String)]) {
        let opencode = dir.join("opencode");
        std::fs::create_dir_all(&opencode).expect("dir");
        let options = SqliteConnectOptions::from_str("sqlite:")
            .expect("options")
            .filename(opencode.join("opencode.db"))
            .create_if_missing(true);
        let mut connection = options.connect().await.expect("db");
        sqlx::query(
            "CREATE TABLE credential (id INTEGER PRIMARY KEY, integration_id TEXT,
             active INTEGER, time_created INTEGER, value TEXT)",
        )
        .execute(&mut connection)
        .await
        .expect("table");
        for (id, integration, active, created, value) in rows {
            sqlx::query("INSERT INTO credential VALUES (?, ?, ?, ?, ?)")
                .bind(id)
                .bind(integration)
                .bind(active)
                .bind(created)
                .bind(value)
                .execute(&mut connection)
                .await
                .expect("row");
        }
        sqlx::Connection::close(connection).await.expect("close");
    }

    fn stored(key: &str, server: Option<&str>) -> String {
        let mut value = json!({"type": "key", "key": key});
        if let Some(server) = server {
            value["metadata"] = json!({"server": server});
        }
        value.to_string()
    }

    #[test]
    fn the_environment_picks_the_data_home() {
        let vars: HashMap<&str, &str> = HashMap::from([("OPENCODE_DB", "custom.db")]);
        let env = OpencodeGoEnv::from_lookup(
            |name| vars.get(name).map(|value| (*value).to_owned()),
            Some(PathBuf::from("/home/someone")),
        )
        .expect("env");
        assert_eq!(env.data_home, PathBuf::from("/home/someone/.local/share"));
        assert_eq!(
            env.database_path(),
            Some(PathBuf::from(
                "/home/someone/.local/share/opencode/custom.db"
            ))
        );
        let xdg: HashMap<&str, &str> =
            HashMap::from([("XDG_DATA_HOME", "/data"), ("OPENCODE_DB", ":memory:")]);
        let env = OpencodeGoEnv::from_lookup(|name| xdg.get(name).map(|v| (*v).to_owned()), None)
            .expect("env");
        assert_eq!(env.data_home, PathBuf::from("/data"));
        assert_eq!(env.database_path(), None);
    }

    #[test]
    fn only_console_keys_are_go_keys() {
        let go = key("go");
        assert_eq!(stored_go_key(&stored(&go, None)), Some(go.clone()));
        assert_eq!(
            stored_go_key(&stored(&go, Some("https://opencode.ai/console/"))),
            Some(go.clone())
        );
        assert_eq!(
            stored_go_key(&stored(&go, Some("https://console.example.test"))),
            None
        );
        assert_eq!(
            stored_go_key(&json!({"type": "oauth", "key": go}).to_string()),
            None
        );
        assert_eq!(stored_go_key("not json"), None);
    }

    #[tokio::test]
    async fn keys_come_from_the_database_then_auth_json_then_the_environment() {
        let dir = tempfile::tempdir().expect("dir");
        let (zen, go, old, other, file, envkey) = (
            key("zen"),
            key("go"),
            key("old"),
            key("other"),
            key("file"),
            key("env"),
        );
        write_database(
            dir.path(),
            &[
                (1, "opencode", Some(1), 10, stored(&zen, None)),
                (2, "opencode-go", Some(0), 30, stored(&old, None)),
                (3, "opencode-go", None, 20, stored(&go, None)),
                (
                    4,
                    "opencode-go",
                    Some(1),
                    5,
                    stored(&other, Some("https://console.example.test")),
                ),
            ],
        )
        .await;
        std::fs::write(
            dir.path().join("opencode").join("auth.json"),
            json!({"opencode-go": {"type": "api", "key": file}}).to_string(),
        )
        .expect("auth");
        let mut env = env_in(dir.path());
        env.api_key = Some(envkey.clone());
        // The active self-hosted row wins the ordering and is then skipped:
        // its console is not opencode.ai, so no Go key comes from that row.
        assert_eq!(discover_keys(&env).await, vec![zen.clone(), file.clone()]);

        // Inline auth hides the database and replaces auth.json.
        env.auth_content = Some(json!({}).to_string());
        assert_eq!(discover_keys(&env).await, vec![envkey.clone()]);
        env.auth_content = Some(json!({"opencode-go": {"type": "api", "key": go}}).to_string());
        assert_eq!(discover_keys(&env).await, vec![go]);
    }

    #[tokio::test]
    async fn a_null_active_row_is_still_read() {
        let dir = tempfile::tempdir().expect("dir");
        let go = key("go");
        write_database(
            dir.path(),
            &[(1, "opencode-go", None, 1, stored(&go, None))],
        )
        .await;
        assert_eq!(discover_keys(&env_in(dir.path())).await, vec![go]);
    }

    #[tokio::test]
    async fn no_key_leaves_opencode_go_out() {
        let dir = tempfile::tempdir().expect("dir");
        let result = read_opencode_go(
            &env_in(dir.path()),
            &reqwest::Client::new(),
            "http://127.0.0.1:9/usage",
        )
        .await;
        assert!(matches!(result, Err(HarnessError::Unsupported { .. })));
    }

    /// Answers by the bearer key: 401 for `rejected`, 403 for `zen`, else
    /// the usage body.
    struct ByKey {
        rejected: String,
        zen: String,
    }

    impl Respond for ByKey {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            let auth = request
                .headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            if auth == format!("Bearer {}", self.rejected) {
                ResponseTemplate::new(401)
            } else if auth == format!("Bearer {}", self.zen) {
                ResponseTemplate::new(403)
            } else {
                ResponseTemplate::new(200).set_body_json(usage_body())
            }
        }
    }

    #[tokio::test]
    async fn a_rejected_key_moves_on_to_the_next() {
        let server = MockServer::start().await;
        let (rejected, zen, good) = (key("rejected"), key("zen"), key("good"));
        Mock::given(method("GET"))
            .and(path("/zen/go/v1/usage"))
            .respond_with(ByKey {
                rejected: rejected.clone(),
                zen: zen.clone(),
            })
            .mount(&server)
            .await;
        let url = format!("{}/zen/go/v1/usage", server.uri());
        let dir = tempfile::tempdir().expect("dir");
        let mut env = env_in(dir.path());
        env.auth_content =
            Some(json!({"opencode-go": {"type": "api", "key": rejected}}).to_string());
        env.api_key = Some(good.clone());
        // auth.json overrides the environment, so only the rejected key is
        // tried: an error naming the status, never the key.
        let account = read_opencode_go(&env, &reqwest::Client::new(), &url)
            .await
            .expect("account");
        assert_eq!(account.state, AccountLimitState::Error);
        assert_eq!(
            account.detail.as_deref(),
            Some("OpenCode Go answered HTTP 401")
        );

        write_database(
            dir.path(),
            &[(1, "opencode", Some(1), 1, stored(&rejected, None))],
        )
        .await;
        env.auth_content = None;
        std::fs::write(
            dir.path().join("opencode").join("auth.json"),
            json!({"opencode-go": {"type": "api", "key": good}}).to_string(),
        )
        .expect("auth");
        let account = read_opencode_go(&env, &reqwest::Client::new(), &url)
            .await
            .expect("account");
        assert_eq!(account.state, AccountLimitState::Ok);
        assert_eq!(account.identity, Some(opencode_go_identity(&good)));
        assert_eq!(account.harness, Some(HarnessKind::Opencode));
        assert_eq!(account.label.as_deref(), Some("OpenCode Go"));
        let ids: Vec<&str> = account.windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, ["go_rolling", "go_weekly", "go_monthly"]);
        assert_eq!(account.windows[0].window_minutes, Some(300));
        assert_eq!(account.windows[2].kind, LimitWindowKind::Monthly);
        assert_eq!(account.windows[2].used_percent, Some(100.0));
    }

    #[tokio::test]
    async fn a_zen_key_without_go_has_no_plan_limits() {
        let server = MockServer::start().await;
        let zen = key("zen");
        Mock::given(method("GET"))
            .and(header("authorization", format!("Bearer {zen}").as_str()))
            .respond_with(ResponseTemplate::new(403))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().expect("dir");
        let mut env = env_in(dir.path());
        env.api_key = Some(zen.clone());
        let account = read_opencode_go(&env, &reqwest::Client::new(), &server.uri())
            .await
            .expect("account");
        assert_eq!(account.state, AccountLimitState::NoPlanLimits);
        assert_eq!(account.identity, Some(opencode_go_identity(&zen)));
        assert!(!format!("{account:?}").contains(&zen));
    }

    /// Reads this host's real OpenCode Go account. Run by hand with
    /// `--ignored --nocapture`; prints only the state and window shape.
    #[tokio::test]
    #[ignore = "reads the live OpenCode Go account"]
    async fn live_read() {
        let env = OpencodeGoEnv::from_process().expect("home");
        let keys = discover_keys(&env).await;
        println!("keys found: {}", keys.len());
        match read_opencode_go(&env, &reqwest::Client::new(), USAGE_URL).await {
            Ok(account) => println!(
                "state {:?}, detail {:?}, windows {:?}, identity set: {}",
                account.state,
                account.detail,
                account
                    .windows
                    .iter()
                    .map(|window| (window.id.clone(), window.used_percent))
                    .collect::<Vec<_>>(),
                account.identity.is_some()
            ),
            Err(error) => println!("left out: {error}"),
        }
    }

    #[test]
    fn a_partial_usage_body_is_not_read() {
        let mut body = usage_body();
        body["usage"]
            .as_object_mut()
            .expect("usage")
            .remove("monthly");
        assert_eq!(opencode_go_windows(&body), None);
    }
}
