//! Model catalogue shape selection and alias merging (ADR-015).

use h4rn_protocol::{ProxyModelShape, ProxyModelSource};
use h4rn_proxy::{MemorySecretStore, ProfileStore, list_models};
use serde_json::json;
use std::sync::Arc;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

struct WithoutHeader(&'static str);

impl wiremock::Match for WithoutHeader {
    fn matches(&self, request: &Request) -> bool {
        !request.headers.contains_key(self.0)
    }
}

async fn profile(
    server: &MockServer,
    management_key: Option<&str>,
) -> (tempfile::TempDir, h4rn_proxy::ResolvedProfile) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = ProfileStore::open(dir.path(), Arc::new(MemorySecretStore::new())).expect("store");
    let resolved = store
        .add(h4rn_protocol::ProxyProfileDraft {
            name: "mock".into(),
            base_url: server.uri(),
            management_key: management_key.map(str::to_owned),
            api_key: Some("sk-client".into()),
            default: true,
        })
        .expect("add");
    (dir, resolved)
}

#[tokio::test]
async fn all_three_response_shapes_merge_into_one_catalogue() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .and(WithoutHeader("anthropic-version"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": [
                {"id": "gpt-6.1-sol", "display_name": "GPT 6.1 Sol", "max_context_length": 400000,
                 "max_output_length": 128000, "reasoning_parameters": {"effort": "high"}}
            ]
        })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .and(header("anthropic-version", "2023-06-01"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": [
                {"id": "claude-sonnet-5", "type": "model", "display_name": "Sonnet 5",
                 "max_input_tokens": 200000, "max_tokens": 64000}
            ]
        })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1beta/models"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "models": [
                {"name": "models/gemini-3-pro", "displayName": "Gemini 3 Pro",
                 "inputTokenLimit": 1000000, "outputTokenLimit": 65536}
            ]
        })))
        .mount(&server)
        .await;

    let (_dir, profile) = profile(&server, None).await;
    let catalog = list_models(&reqwest::Client::new(), &profile)
        .await
        .expect("catalogue");
    assert!(!catalog.aliases_merged);

    let ids: Vec<&str> = catalog
        .models
        .iter()
        .map(|model| model.id.as_str())
        .collect();
    assert_eq!(ids, vec!["claude-sonnet-5", "gemini-3-pro", "gpt-6.1-sol"]);

    let gpt = catalog
        .models
        .iter()
        .find(|model| model.id == "gpt-6.1-sol")
        .expect("gpt");
    assert_eq!(gpt.shape, ProxyModelShape::OpenAi);
    assert_eq!(gpt.context_length, Some(400_000));
    assert_eq!(gpt.max_output_tokens, Some(128_000));
    assert!(gpt.fork_enriched);

    let claude = catalog
        .models
        .iter()
        .find(|model| model.id == "claude-sonnet-5")
        .expect("claude");
    assert_eq!(claude.shape, ProxyModelShape::Claude);
    assert_eq!(claude.context_length, Some(200_000));

    let gemini = catalog
        .models
        .iter()
        .find(|model| model.id == "gemini-3-pro")
        .expect("gemini");
    assert_eq!(gemini.shape, ProxyModelShape::Gemini);
    assert_eq!(gemini.source, ProxyModelSource::Gemini);
}

#[tokio::test]
async fn management_aliases_are_merged_without_copying_credentials() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .and(WithoutHeader("anthropic-version"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": [{"id": "gpt-6.1-sol"}]
        })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .and(header("anthropic-version", "2023-06-01"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": []})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1beta/models"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v0/management/config"))
        .and(header("authorization", "Bearer mgmt-secret"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "oauth": {
                "model-alias": {
                    "claude": [
                        {"name": "claude-sonnet-5", "alias": "sonnet", "display-name": "Sonnet"}
                    ]
                }
            },
            "openai-compatibility": [
                {"models": [{"name": "gpt-6.1-sol", "alias": "gpt"}]}
            ],
            "api-keys": {
                "gemini": [
                    // The key is never copied into the catalogue.
                    {"api-key": "super-secret-key", "models": [{"name": "gemini-3-pro"}]}
                ]
            }
        })))
        .mount(&server)
        .await;

    let (_dir, profile) = profile(&server, Some("mgmt-secret")).await;
    let catalog = list_models(&reqwest::Client::new(), &profile)
        .await
        .expect("catalogue");
    assert!(catalog.aliases_merged);

    let sonnet = catalog
        .models
        .iter()
        .find(|model| model.id == "sonnet")
        .expect("alias");
    assert_eq!(sonnet.alias_of.as_deref(), Some("claude-sonnet-5"));
    assert_eq!(sonnet.source, ProxyModelSource::Alias);
    assert_eq!(sonnet.shape, ProxyModelShape::Claude);

    let gpt = catalog
        .models
        .iter()
        .find(|model| model.id == "gpt")
        .expect("compatibility alias");
    assert_eq!(gpt.source, ProxyModelSource::Compatibility);

    let gemini = catalog
        .models
        .iter()
        .find(|model| model.id == "gemini-3-pro")
        .expect("credential model");
    assert_eq!(gemini.source, ProxyModelSource::Credential);

    let serialized = serde_json::to_string(&catalog).expect("serialize");
    assert!(!serialized.contains("super-secret-key"));
    assert!(!serialized.contains("mgmt-secret"));
    assert!(!serialized.contains("sk-client"));
}

#[tokio::test]
async fn a_rejected_client_key_is_an_unauthorized_error() {
    let server = MockServer::start().await;
    for route in ["/v1/models", "/v1beta/models"] {
        Mock::given(method("GET"))
            .and(path(route))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
    }
    let (_dir, profile) = profile(&server, None).await;
    let error = list_models(&reqwest::Client::new(), &profile)
        .await
        .expect_err("unauthorized");
    assert_eq!(error.kind, h4rn_proxy::ProxyErrorKind::Unauthorized);
    assert!(!error.to_string().contains("sk-client"));
}

#[tokio::test]
async fn an_empty_proxy_is_an_upstream_error_with_a_hint() {
    let server = MockServer::start().await;
    for route in ["/v1/models", "/v1beta/models"] {
        Mock::given(method("GET"))
            .and(path(route))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": [], "models": []})),
            )
            .mount(&server)
            .await;
    }
    let (_dir, profile) = profile(&server, None).await;
    let error = list_models(&reqwest::Client::new(), &profile)
        .await
        .expect_err("empty");
    assert_eq!(error.kind, h4rn_proxy::ProxyErrorKind::Upstream);
    assert!(error.hint.is_some());
}

mod cached {
    use std::sync::Arc;
    use std::time::Duration;

    use h4rn_protocol::ProxyProfileDraft;
    use h4rn_proxy::{DEFAULT_CAPABILITY_TTL, MemorySecretStore, ProxyService};
    use serde_json::json;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn key() -> String {
        // Built at runtime so no credential-shaped literal sits in the tree.
        ["client", "key", "fixture"].join("-")
    }

    async fn delayed_models(server: &MockServer, delay: Duration) {
        Mock::given(method("GET"))
            .and(path("/v1/models"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(delay)
                    .set_body_json(json!({"data": [{"id": "served-model"}]})),
            )
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path("/v1beta/models"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(delay)
                    .set_body_json(json!({"models": [{"name": "models/gemini-served"}]})),
            )
            .mount(server)
            .await;
    }

    fn open(dir: &std::path::Path) -> ProxyService {
        ProxyService::open(
            dir,
            Arc::new(MemorySecretStore::new()),
            DEFAULT_CAPABILITY_TTL,
        )
        .expect("service")
    }

    #[tokio::test]
    async fn the_three_shapes_are_read_concurrently() {
        let server = MockServer::start().await;
        let delay = Duration::from_millis(400);
        delayed_models(&server, delay).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let service = open(dir.path());
        let id = service
            .add_profile(ProxyProfileDraft {
                name: "mock".into(),
                base_url: server.uri(),
                management_key: None,
                api_key: Some(key()),
                default: true,
            })
            .expect("profile")
            .id;
        let started = std::time::Instant::now();
        let catalog = service.models(&id).await.expect("models");
        // Three sequential reads would take at least 3 × the delay.
        assert!(
            started.elapsed() < delay * 5 / 2,
            "took {:?}",
            started.elapsed()
        );
        assert!(
            catalog
                .models
                .iter()
                .any(|model| model.id == "served-model")
        );
    }

    #[tokio::test]
    async fn the_catalogue_survives_a_restart_and_is_served_from_cache() {
        let server = MockServer::start().await;
        delayed_models(&server, Duration::ZERO).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let id = {
            let service = open(dir.path());
            let id = service
                .add_profile(ProxyProfileDraft {
                    name: "mock".into(),
                    base_url: server.uri(),
                    management_key: None,
                    api_key: Some(key()),
                    default: true,
                })
                .expect("profile")
                .id;
            service.models(&id).await.expect("models");
            service.catalogs_persisted().await;
            id
        };
        let on_disk = std::fs::read_to_string(dir.path().join("proxy-models.json")).expect("file");
        assert!(on_disk.contains("served-model"));
        assert!(!on_disk.contains(&key()));

        // A restarted service answers from disk without touching the proxy.
        server.reset().await;
        let service = open(dir.path());
        let cached = service.models_cached(&id, false).await.expect("cached");
        assert!(cached.models.iter().any(|model| model.id == "served-model"));
        assert!(
            server
                .received_requests()
                .await
                .unwrap_or_default()
                .is_empty()
        );

        // A refresh that fails keeps the last catalogue.
        assert!(service.models_cached(&id, true).await.is_err());
        assert!(service.cached_models(&id).is_some());

        // Editing the profile drops it, on disk too.
        service
            .update_profile(
                &id,
                h4rn_protocol::ProxyProfilePatch {
                    name: Some("renamed".into()),
                    base_url: None,
                    management_key: None,
                    clear_management_key: false,
                    api_key: None,
                    clear_api_key: false,
                    default: None,
                },
            )
            .expect("update");
        assert!(service.cached_models(&id).is_none());
        service.catalogs_persisted().await;
        let reopened = open(dir.path());
        assert!(reopened.cached_models(&id).is_none());
    }

    fn draft(base_url: String) -> ProxyProfileDraft {
        ProxyProfileDraft {
            name: "mock".into(),
            base_url,
            management_key: None,
            api_key: Some(key()),
            default: true,
        }
    }

    async fn serving(server: &MockServer, model: &str, delay: Duration) {
        Mock::given(method("GET"))
            .and(path("/v1/models"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(delay)
                    .set_body_json(json!({"data": [{"id": model}]})),
            )
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path("/v1beta/models"))
            .respond_with(ResponseTemplate::new(404))
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn concurrent_reads_of_one_profile_share_one_request() {
        let server = MockServer::start().await;
        serving(&server, "served-model", Duration::from_millis(300)).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let service = open(dir.path());
        let id = service
            .add_profile(draft(server.uri()))
            .expect("profile")
            .id;
        let mut events = service.subscribe();

        let (first, second, third) = tokio::join!(
            service.models(&id),
            service.models(&id),
            service.models(&id)
        );
        for catalog in [first, second, third] {
            assert_eq!(catalog.expect("models").models[0].id, "served-model");
        }
        let gemini_reads = server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|request| request.url.path() == "/v1beta/models")
            .count();
        assert_eq!(gemini_reads, 1, "one network read for three callers");

        // And one change event, not three.
        let mut changes = 0;
        while let Ok(event) = events.try_recv() {
            if matches!(event, h4rn_protocol::ProxyEvent::ModelsChanged { .. }) {
                changes += 1;
            }
        }
        assert_eq!(changes, 1);
    }

    #[tokio::test]
    async fn a_read_that_overlaps_a_profile_edit_is_never_cached() {
        let old = MockServer::start().await;
        serving(&old, "old-model", Duration::from_millis(400)).await;
        let new = MockServer::start().await;
        serving(&new, "new-model", Duration::ZERO).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let service = Arc::new(open(dir.path()));
        let id = service.add_profile(draft(old.uri())).expect("profile").id;
        let mut events = service.subscribe();

        let read = tokio::spawn({
            let service = Arc::clone(&service);
            let id = id.clone();
            async move { service.models(&id).await }
        });
        // Edit the profile while the read against the old proxy is running.
        tokio::time::sleep(Duration::from_millis(100)).await;
        service
            .update_profile(
                &id,
                h4rn_protocol::ProxyProfilePatch {
                    name: None,
                    base_url: Some(new.uri()),
                    management_key: None,
                    clear_management_key: false,
                    api_key: None,
                    clear_api_key: false,
                    default: None,
                },
            )
            .expect("update");

        let catalog = read.await.expect("join").expect("models");
        assert_eq!(catalog.models[0].id, "new-model", "the read restarted");
        let cached = service.cached_models(&id).expect("cached");
        assert!(cached.models.iter().all(|model| model.id != "old-model"));
        service.catalogs_persisted().await;
        let on_disk = std::fs::read_to_string(dir.path().join("proxy-models.json")).expect("file");
        assert!(!on_disk.contains("old-model"));
        while let Ok(event) = events.try_recv() {
            if let h4rn_protocol::ProxyEvent::ModelsChanged { catalog, .. } = event {
                assert!(catalog.models.iter().all(|model| model.id != "old-model"));
            }
        }
    }

    #[tokio::test]
    async fn a_failed_read_that_overlaps_a_profile_edit_reads_the_new_settings() {
        let old = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(500).set_delay(Duration::from_millis(400)))
            .mount(&old)
            .await;
        let new = MockServer::start().await;
        serving(&new, "new-model", Duration::ZERO).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let service = Arc::new(open(dir.path()));
        let id = service.add_profile(draft(old.uri())).expect("profile").id;

        let read = tokio::spawn({
            let service = Arc::clone(&service);
            let id = id.clone();
            async move { service.models(&id).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        service
            .update_profile(
                &id,
                h4rn_protocol::ProxyProfilePatch {
                    name: None,
                    base_url: Some(new.uri()),
                    management_key: None,
                    clear_management_key: false,
                    api_key: None,
                    clear_api_key: false,
                    default: None,
                },
            )
            .expect("update");

        let catalog = read
            .await
            .expect("join")
            .expect("the old URL's error is not reported");
        assert_eq!(catalog.models[0].id, "new-model");
    }
}
