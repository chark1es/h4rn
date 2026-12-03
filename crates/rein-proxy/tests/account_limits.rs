//! Account limits read through a mock CLIProxyAPI (ADR-064).
//!
//! Upstream and the fork answer the same routes, so the fixtures differ only
//! in what each build is known to do: upstream answers `api-call` and plugin
//! quota on v0; the fork adds passive `quota.signals`, `observed_at` and plugin
//! groups; a v8-only build answers 404 on v0 and is read through v8 names.

use std::sync::Arc;

use rein_harness::account_limits::identity;
use rein_protocol::{
    AccountLimitSource, AccountLimitSourceKind, AccountLimitSourceState, AccountLimitState,
    HarnessKind, LimitWindowKind, ProxyProfileDraft,
};
use rein_proxy::{DEFAULT_CAPABILITY_TTL, MemorySecretStore, ProxyService};
use serde_json::{Value, json};
use wiremock::matchers::{body_partial_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// A management key built at runtime, so no credential-shaped literal sits in
/// the source.
fn management_key() -> String {
    format!("{}-{}", "mgmt", "fixture")
}

fn email(user: &str) -> String {
    format!("{user}@{}", "example.test")
}

async fn read(server_uri: &str, key: Option<String>) -> AccountLimitSource {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = ProxyService::open(
        dir.path(),
        Arc::new(MemorySecretStore::new()),
        DEFAULT_CAPABILITY_TTL,
    )
    .expect("service");
    let profile = service
        .add_profile(ProxyProfileDraft {
            name: "home".into(),
            base_url: format!("{server_uri}/v1"),
            management_key: key,
            api_key: None,
            access_keys: Vec::new(),
            default: true,
        })
        .await
        .expect("profile");
    service.account_limits(&profile.id).await.expect("read")
}

fn bearer() -> String {
    format!("Bearer {}", management_key())
}

/// An `api-call` reply wrapping a provider answer.
fn provider_reply(status: u16, body: &Value) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(json!({
        "status_code": status,
        "header": {},
        "body": body.to_string(),
    }))
}

fn codex_usage() -> Value {
    json!({
        "plan_type": "plus",
        "rate_limit": {
            "primary_window": {"used_percent": 40, "reset_at": 1_796_212_981, "limit_window_seconds": 18_000},
            "secondary_window": {"used_percent": 10, "reset_at": 1_796_799_781, "limit_window_seconds": 604_800}
        }
    })
}

fn claude_usage() -> Value {
    json!({
        "five_hour": {"utilization": 20.0, "resets_at": "2026-12-01T18:00:00Z"},
        "seven_day": {"utilization": 60.0, "resets_at": "2026-12-05T00:00:00Z"},
        "limits": [{"kind": "weekly_scoped", "percent": 35, "resets_at": "2026-12-05T00:00:00Z",
                    "scope": {"model": {"display_name": "Opus"}}}]
    })
}

fn account<'a>(source: &'a AccountLimitSource, id: &str) -> &'a rein_protocol::AccountLimit {
    source
        .accounts
        .iter()
        .find(|account| account.id == id)
        .unwrap_or_else(|| panic!("account {id} in {:?}", source.accounts))
}

#[tokio::test]
async fn an_upstream_shaped_proxy_reads_each_account_live() {
    let server = MockServer::start().await;
    let workspace = format!("{}-{}", "acct", "0001");
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .and(header("authorization", bearer().as_str()))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"id": "codex-a.json", "auth_index": "1", "name": "codex-a.json", "provider": "codex",
             "email": email("codex"), "disabled": false, "status": "active",
             "id_token": {"chatgpt_account_id": workspace, "plan_type": "plus"},
             "cooldowns": [{"scope": "credential", "reason": "quota", "retry_at": "2099-01-01T00:00:00Z",
                            "remaining_seconds": 60}]},
            {"id": "claude-a.json", "auth_index": "2", "name": "claude-a.json", "provider": "claude",
             "email": email("claude"), "disabled": false, "cooldowns": []},
            {"id": "codex-b.json", "auth_index": "3", "name": "codex-b.json", "provider": "codex",
             "email": email("off"), "disabled": true},
            {"id": "synthetic-a.json", "auth_index": "4", "name": "synthetic-a.json", "provider": "synthetic",
             "supports_quota": true, "quota_probe": {"url": "https://quota.example.test"}},
            {"id": "xai-a.json", "auth_index": "5", "name": "xai-a.json", "provider": "xai"}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(header("authorization", bearer().as_str()))
        .and(body_partial_json(json!({
            "auth_index": "1",
            "url": "https://chatgpt.com/backend-api/wham/usage",
            "header": {"Authorization": "Bearer $TOKEN$", "Chatgpt-Account-Id": workspace},
        })))
        .respond_with(provider_reply(200, &codex_usage()))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "auth_index": "1",
            "url": "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        })))
        .respond_with(provider_reply(
            200,
            &json!({"credits": [{"id": "c1", "status": "available", "reset_type": "codex_rate_limits",
                                 "expires_at": "2099-01-01T00:00:00Z"}]}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "auth_index": "2",
            "url": "https://api.anthropic.com/api/oauth/usage",
            "header": {"anthropic-beta": "oauth-2025-04-20"},
        })))
        .respond_with(provider_reply(200, &claude_usage()))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/quota/fetch"))
        .and(body_partial_json(json!({"auth_index": "4"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "subscription": {"plan": "Synthetic"},
            "summary": [
                {"key": "subscription_used", "label": "Subscription usage", "value": 30, "unit": "usage"},
                {"key": "subscription_limit", "label": "Subscription allowance", "value": 120, "unit": "usage"}
            ]
        })))
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    assert_eq!(source.kind, AccountLimitSourceKind::Proxy);
    assert_eq!(source.label, "home");
    assert_eq!(source.state, AccountLimitSourceState::Ok);
    assert!(source.harnesses.is_empty(), "the caller fills these in");
    let ids: Vec<_> = source
        .accounts
        .iter()
        .map(|account| account.id.as_str())
        .collect();
    assert_eq!(ids, ["1", "2", "3", "4", "5"], "the proxy's order is kept");

    let codex = account(&source, "1");
    assert_eq!(codex.state, AccountLimitState::Ok);
    assert_eq!(codex.harness, Some(HarnessKind::Codex));
    assert_eq!(codex.label.as_deref(), Some(email("codex").as_str()));
    assert_eq!(codex.plan.as_deref(), Some("Plus"));
    assert_eq!(codex.windows.len(), 2);
    assert_eq!(codex.windows[0].id, "five_hour");
    assert_eq!(codex.windows[0].used_percent, Some(40.0));
    assert!(!codex.windows[0].observed);
    assert_eq!(codex.reset_credits, Some(1));
    assert!(codex.cooling_until.is_some(), "the cooldown is reported");
    // The same account signed in locally in that workspace has this key.
    assert_eq!(
        codex.identity,
        identity::codex_identity(&email("codex"), Some(&workspace))
    );
    assert_eq!(source.hub, None, "a loopback proxy is machine-local");

    let claude = account(&source, "2");
    assert_eq!(claude.state, AccountLimitState::Ok);
    assert_eq!(claude.harness, Some(HarnessKind::ClaudeCode));
    let ids: Vec<_> = claude
        .windows
        .iter()
        .map(|window| window.id.as_str())
        .collect();
    assert_eq!(ids, ["five_hour", "seven_day", "seven_day:opus"]);
    assert!(claude.cooling_until.is_none());
    assert_eq!(
        claude.identity,
        identity::email_identity("claude-code", &email("claude"))
    );

    let disabled = account(&source, "3");
    assert_eq!(disabled.state, AccountLimitState::Disabled);
    assert!(disabled.windows.is_empty());

    let plugin = account(&source, "4");
    assert_eq!(plugin.state, AccountLimitState::Ok);
    assert_eq!(plugin.plan.as_deref(), Some("Synthetic"));
    assert_eq!(plugin.windows[0].kind, LimitWindowKind::Credits);
    assert_eq!(plugin.windows[0].used, Some(30.0));
    assert_eq!(plugin.windows[0].limit, Some(120.0));

    let other = account(&source, "5");
    assert_eq!(other.state, AccountLimitState::Unsupported);
    assert_eq!(other.harness, None);
    assert_eq!(other.identity, None, "nothing names this credential");

    // The disabled credential was never probed.
    let requests = server.received_requests().await.expect("requests");
    assert!(requests.iter().all(|request| {
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        body.get("auth_index").and_then(Value::as_str) != Some("3")
    }));
}

#[tokio::test]
async fn a_fork_shaped_proxy_falls_back_to_observed_signals_and_reads_plugin_groups() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "observed_at": "2026-12-01T10:05:00Z",
            "files": [
                {"id": "claude-a.json", "auth_index": "a1", "name": "claude-a.json", "provider": "claude",
                 "label": "work", "disabled": false, "recent_requests": [],
                 "quota": {"observed_at": "2026-12-01T10:00:00Z", "signals": {
                     "Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
                     "Anthropic-Ratelimit-Unified-5h-Reset": "1796212981",
                     "Anthropic-Ratelimit-Unified-7d-Utilization": "0.5"
                 }},
                 "model_quotas": {}},
                {"id": "synthetic-a.json", "auth_index": "a2", "name": "synthetic-a.json",
                 "provider": "synthetic", "supports_quota": true, "quota_provider": "synthetic",
                 "quota": {"signals": {}}}
            ]
        })))
        .mount(&server)
        .await;
    // The provider refuses the live read; only its status may surface.
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({"auth_index": "a1"})))
        .respond_with(provider_reply(
            401,
            &json!({"error": {"message": "token SECRET-SHOULD-NOT-LEAK expired"}}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/quota/fetch"))
        .and(body_partial_json(json!({"auth_index": "a2"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "subscription": {"plan": "Synthetic"},
            "groups": [{"displayName": "Weekly credits", "buckets": [
                {"window": "weekly", "remainingFraction": 0.8, "resetTime": "2026-12-08T00:00:00Z",
                 "description": "80% weekly credits remaining"}
            ]}],
            "summary": [{"key": "weekly_remaining", "label": "Weekly credits remaining", "value": 80, "unit": "%"}]
        })))
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    assert_eq!(source.state, AccountLimitSourceState::Ok);

    let claude = account(&source, "a1");
    assert_eq!(claude.state, AccountLimitState::Ok);
    assert_eq!(claude.label.as_deref(), Some("work"));
    assert_eq!(claude.windows.len(), 2);
    assert!(claude.windows.iter().all(|window| window.observed));
    assert!(claude.windows[0].observed_at.is_some());
    assert_eq!(claude.windows[0].used_percent, Some(25.0));
    let detail = claude.detail.as_deref().unwrap_or_default();
    assert!(detail.contains("HTTP 401"), "{detail}");
    assert!(
        !detail.contains("SECRET"),
        "no provider body leaks: {detail}"
    );

    let plugin = account(&source, "a2");
    assert_eq!(plugin.state, AccountLimitState::Ok);
    assert_eq!(plugin.windows.len(), 1, "the summary repeats the bucket");
    assert_eq!(plugin.windows[0].kind, LimitWindowKind::Weekly);
    let used = plugin.windows[0].used_percent.unwrap_or_default();
    assert!((used - 20.0).abs() < 1e-9, "{used}");
}

#[tokio::test]
async fn a_v8_only_proxy_is_read_through_its_v8_routes_once_discovered() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v8/management/credentials"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"auth_index": "1", "provider": "codex", "name": "one.json"},
            {"auth_index": "2", "provider": "codex", "name": "two.json"},
            {"auth_index": "3", "provider": "synthetic", "name": "three.json",
             "supports_quota": true, "quota_plugin_id": "synthetic"}
        ]})))
        .mount(&server)
        .await;
    // Every call in flight may race the first probe; after that v0 is skipped.
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v8/management/requests/api-call"))
        .and(body_partial_json(
            json!({"url": "https://chatgpt.com/backend-api/wham/usage"}),
        ))
        .respond_with(provider_reply(200, &codex_usage()))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v8/management/requests/api-call"))
        .and(body_partial_json(json!({
            "url": "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
        })))
        .respond_with(provider_reply(500, &json!({})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/quota/fetch"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v8/management/plugins/synthetic/quota"))
        .and(body_partial_json(json!({"auth_index": "3"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "groups": [{"displayName": "Search", "buckets": [
                {"window": "hourly", "remainingFraction": 0.5}
            ]}]
        })))
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    assert_eq!(source.state, AccountLimitSourceState::Ok);
    for id in ["1", "2"] {
        let codex = account(&source, id);
        assert_eq!(codex.state, AccountLimitState::Ok, "{codex:?}");
        assert_eq!(codex.windows.len(), 2);
        assert_eq!(
            codex.reset_credits, None,
            "a failed credit read stays unreported"
        );
    }
    let plugin = account(&source, "3");
    assert_eq!(plugin.state, AccountLimitState::Ok, "{plugin:?}");
    assert_eq!(plugin.windows[0].window_minutes, Some(60));

    let requests = server.received_requests().await.expect("requests");
    let v0_calls = requests
        .iter()
        .filter(|request| request.url.path() == "/v0/management/api-call")
        .count();
    // Each Codex account asks usage and credits side by side, so both calls
    // of both accounts may race the first probe; nothing after it.
    let racing = 2 * 2;
    assert!(
        v0_calls <= racing,
        "v0 api-call is not retried once v8 answered ({v0_calls} calls)"
    );
}

#[tokio::test]
async fn a_proxy_without_api_call_shows_signals_or_says_it_cannot_read() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"auth_index": "1", "provider": "codex", "name": "seen.json",
             "quota": {"observed_at": "2026-12-01T10:00:00Z", "signals": {
                 "X-Codex-Primary-Used-Percent": "90",
                 "X-Codex-Primary-Window-Minutes": "300",
                 "X-Codex-Plan-Type": "pro"
             }}},
            {"auth_index": "2", "provider": "codex", "name": "unseen.json", "quota": {"signals": {}}}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v8/management/requests/api-call"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    let seen = account(&source, "1");
    assert_eq!(seen.state, AccountLimitState::Ok);
    assert_eq!(seen.plan.as_deref(), Some("Pro"));
    assert_eq!(seen.windows.len(), 1);
    assert!(seen.windows[0].observed);
    assert_eq!(seen.windows[0].used_percent, Some(90.0));

    let unseen = account(&source, "2");
    assert_eq!(unseen.state, AccountLimitState::Unsupported);
    assert!(unseen.windows.is_empty());
}

#[tokio::test]
async fn a_profile_without_a_management_key_is_not_read() {
    let server = MockServer::start().await;
    let source = read(&server.uri(), None).await;
    assert_eq!(source.state, AccountLimitSourceState::ManagementKeyMissing);
    assert!(source.accounts.is_empty());
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .is_empty()
    );
}

#[tokio::test]
async fn a_rejected_management_key_is_reported() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&server)
        .await;
    let source = read(&server.uri(), Some(management_key())).await;
    assert_eq!(source.state, AccountLimitSourceState::ManagementKeyRejected);
}

#[tokio::test]
async fn a_credential_list_without_files_is_not_read_as_an_empty_pool() {
    // A 200 that is not a listing (a gateway page, a changed shape) is not
    // a confirmed listing, so it can never make the hub's credentials look
    // removed; an empty `files` array is a real, empty pool.
    for (body, state, empty) in [
        (
            json!({"status": "ok"}),
            AccountLimitSourceState::Unsupported,
            true,
        ),
        (
            json!({"files": "none"}),
            AccountLimitSourceState::Unsupported,
            true,
        ),
        (json!({"files": []}), AccountLimitSourceState::Ok, true),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/v0/management/auth-files"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body.clone()))
            .mount(&server)
            .await;
        let source = read(&server.uri(), Some(management_key())).await;
        assert_eq!(source.state, state, "{body}");
        assert_eq!(source.accounts.is_empty(), empty, "{body}");
    }
}

#[tokio::test]
async fn a_proxy_with_management_off_is_unsupported() {
    let server = MockServer::start().await;
    // Every management route 404s when the management API is disabled.
    let source = read(&server.uri(), Some(management_key())).await;
    assert_eq!(source.state, AccountLimitSourceState::Unsupported);
    assert!(source.detail.as_deref().unwrap_or_default().contains("404"));
}

#[tokio::test]
async fn an_unreachable_proxy_is_reported() {
    // Bind and drop a listener so the port is closed.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let address = listener.local_addr().expect("address");
    drop(listener);
    let source = read(&format!("http://{address}"), Some(management_key())).await;
    assert_eq!(source.state, AccountLimitSourceState::Unreachable);
}

#[tokio::test]
async fn an_antigravity_credential_is_read_like_the_local_cli_and_named_by_google() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"id": "ag-a.json", "auth_index": "9", "name": "ag-a.json", "provider": "antigravity"},
            {"id": "ag-b.json", "auth_index": "10", "name": "ag-b.json", "provider": "antigravity",
             "email": email("ag")}
        ]})))
        .mount(&server)
        .await;
    // Daily answers no summary buckets, prod fails: the per-model quotas
    // stand in.
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "url": "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
            "data": "{}",
        })))
        .respond_with(provider_reply(200, &json!({"groups": []})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "url": "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        })))
        .respond_with(provider_reply(503, &json!({})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "url": "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
        })))
        .respond_with(provider_reply(
            200,
            &json!({"models": {"gemini-a": {"quotaInfo": {"remainingFraction": 0.25}}}}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "url": "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
        })))
        .respond_with(provider_reply(403, &json!({})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "method": "GET",
            "url": "https://www.googleapis.com/oauth2/v2/userinfo",
        })))
        .respond_with(provider_reply(200, &json!({"id": "1234567890"})))
        .expect(2)
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    let antigravity = account(&source, "9");
    assert_eq!(
        antigravity.state,
        AccountLimitState::Ok,
        "{:?}",
        antigravity.detail
    );
    assert_eq!(antigravity.harness, Some(HarnessKind::Antigravity));
    assert_eq!(antigravity.windows.len(), 1);
    assert_eq!(antigravity.windows[0].id, "gemini-quota");
    assert_eq!(antigravity.windows[0].used_percent, Some(75.0));
    assert_eq!(
        antigravity.identity,
        Some(identity::google_account_identity("1234567890"))
    );
    // A listed email does not win over the Google account: a local sign-in
    // that has the email is named by the same fingerprint, so they pool.
    let listed = account(&source, "10");
    assert_eq!(listed.label.as_deref(), Some(email("ag").as_str()));
    assert_eq!(
        listed.identity,
        Some(identity::google_account_identity("1234567890"))
    );
}

#[tokio::test]
async fn a_slow_reset_credits_call_does_not_cost_the_codex_usage() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"auth_index": "1", "provider": "codex", "name": "codex-a.json", "email": email("codex")}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(
            json!({"url": "https://chatgpt.com/backend-api/wham/usage"}),
        ))
        .respond_with(provider_reply(200, &codex_usage()))
        .mount(&server)
        .await;
    // The optional credits call answers only after its budget.
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "url": "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        })))
        .respond_with(
            provider_reply(200, &json!({"credits": []}))
                .set_delay(std::time::Duration::from_secs(8)),
        )
        .mount(&server)
        .await;

    let started = std::time::Instant::now();
    let source = read(&server.uri(), Some(management_key())).await;
    assert!(started.elapsed() < std::time::Duration::from_secs(8));
    let codex = account(&source, "1");
    assert_eq!(codex.state, AccountLimitState::Ok, "{:?}", codex.detail);
    assert_eq!(codex.windows.len(), 2);
    assert_eq!(codex.reset_credits, None);
}

#[tokio::test]
async fn an_antigravity_credential_read_by_its_plugin_is_still_named_by_google() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v0/management/auth-files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"auth_index": "7", "provider": "antigravity", "email": email("ag"),
             "supports_quota": true, "quota_plugin_id": "antigravity-quota"}
        ]})))
        .mount(&server)
        .await;
    // Every direct Cloud Code read fails; the fork's quota plugin answers.
    for operation in ["retrieveUserQuotaSummary", "fetchAvailableModels"] {
        for host in [
            "https://daily-cloudcode-pa.googleapis.com",
            "https://cloudcode-pa.googleapis.com",
        ] {
            Mock::given(method("POST"))
                .and(path("/v0/management/api-call"))
                .and(body_partial_json(
                    json!({"url": format!("{host}/v1internal:{operation}")}),
                ))
                .respond_with(provider_reply(503, &json!({})))
                .mount(&server)
                .await;
        }
    }
    Mock::given(method("POST"))
        .and(path("/v0/management/quota/fetch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "groups": [{"displayName": "Gemini", "buckets": [
                {"bucketId": "daily", "window": "daily", "remainingFraction": 0.4}
            ]}]
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v0/management/api-call"))
        .and(body_partial_json(json!({
            "method": "GET",
            "url": "https://www.googleapis.com/oauth2/v2/userinfo",
        })))
        .respond_with(provider_reply(200, &json!({"id": "1234567890"})))
        .expect(1)
        .mount(&server)
        .await;

    let source = read(&server.uri(), Some(management_key())).await;
    let account = account(&source, "7");
    assert_eq!(account.state, AccountLimitState::Ok, "{:?}", account.detail);
    assert_eq!(account.windows.len(), 1);
    // The same key a local read of this Google account takes, whichever
    // path read the quota, with the email kept as an alias.
    assert_eq!(
        account.identity,
        Some(identity::google_account_identity("1234567890"))
    );
    assert_eq!(
        account.aliases,
        identity::email_identity("antigravity", &email("ag"))
            .into_iter()
            .collect::<Vec<_>>()
    );
}
