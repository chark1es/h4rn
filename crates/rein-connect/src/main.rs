//! `rein-connect` process entry point.

use rein_connect::{Config, build_state, serve};

fn main() -> anyhow::Result<()> {
    // `H4RN_CONNECT_*` settings from 1.x become `REIN_CONNECT_*` ones
    // (ADR-066). This mutates the environment, so it runs before the async
    // runtime starts threads.
    // SAFETY: no other thread exists yet.
    let promoted = unsafe { rein_protocol::legacy::promote_legacy_env() };
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async_main(promoted))
}

async fn async_main(promoted: Vec<String>) -> anyhow::Result<()> {
    // A `RUST_LOG` kept from 1.x names the old crate targets.
    let directive = std::env::var("RUST_LOG")
        .map(|value| rein_protocol::legacy::log_directive(&value))
        .unwrap_or_else(|_| "rein_connect=info,tower_http=info".into());
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_new(directive)
                .unwrap_or_else(|_| "rein_connect=info,tower_http=info".into()),
        )
        .init();
    for name in promoted {
        tracing::warn!("{}", rein_protocol::legacy::env_deprecation_message(&name));
    }

    let config_path = std::env::args().nth(1).filter(|arg| arg != "--help");
    let config = Config::load(config_path.as_deref().map(std::path::Path::new))?;
    tracing::info!(
        mode = ?config.mode,
        base_url = %config.public_base_url,
        providers = config.providers.len(),
        "configuration loaded"
    );
    let bind = config.bind;
    let state = build_state(config).await?;
    serve(bind, state).await?;
    Ok(())
}
