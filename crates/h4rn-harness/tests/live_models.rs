//! Live model probes against the harness CLIs installed on this machine.
//!
//! Ignored by default: they need real, signed-in CLIs. Run with
//! `cargo test -p h4rn-harness --test live_models -- --ignored --nocapture`.

use std::time::Instant;

use h4rn_harness::{AntigravityHarness, ClaudeCodeHarness, CodexHarness, Harness, OpenCodeHarness};

async fn probe(harness: &dyn Harness) {
    let started = Instant::now();
    let Some(install) = harness.detect() else {
        panic!("{:?} is not installed", harness.kind());
    };
    let detected = started.elapsed();
    let result = harness.list_models(&install).await;
    let elapsed = started.elapsed();
    match result {
        Ok(models) => {
            println!(
                "{:?}: {} models in {:.2}s (detect {:.2}s); default: {:?} efforts {:?}; first: {:?}",
                harness.kind(),
                models.len(),
                elapsed.as_secs_f64(),
                detected.as_secs_f64(),
                models
                    .iter()
                    .find(|model| model.is_default)
                    .map(|model| (&model.id, &model.display_name)),
                models[0].efforts,
                models
                    .iter()
                    .skip(1)
                    .take(4)
                    .map(|model| &model.id)
                    .collect::<Vec<_>>()
            );
            // The `default` alias comes first and is the only marked entry.
            assert_eq!(models[0].id, "default");
            assert!(models[0].is_default);
            assert_eq!(models.iter().filter(|model| model.is_default).count(), 1);
            assert!(models.len() > 1);
        }
        Err(error) => panic!("{:?} failed after {elapsed:?}: {error}", harness.kind()),
    }
}

#[tokio::test]
#[ignore = "needs the real harness CLIs"]
async fn every_installed_harness_lists_its_models_concurrently() {
    let claude = ClaudeCodeHarness::new();
    let codex = CodexHarness::new();
    let opencode = OpenCodeHarness::new();
    let antigravity = AntigravityHarness::new();
    let started = Instant::now();
    tokio::join!(
        probe(&claude),
        probe(&codex),
        probe(&opencode),
        probe(&antigravity)
    );
    println!("all four: {:.2}s", started.elapsed().as_secs_f64());
}
