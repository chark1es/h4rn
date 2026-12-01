//! Every adapter reports when a pull request merged or closed.
//!
//! The auto-settle sweep (ADR-056) settles a thread from these times, so each
//! forge is checked against a recorded response under `tests/fixtures`.

use chrono::{DateTime, TimeZone, Utc};
use h4rn_protocol::{ForgeKind, ForgePrState, ForgePrSummary, ForgeRepoRef};
use serde_json::Value;

fn repo(forge: ForgeKind, base_url: &str) -> ForgeRepoRef {
    ForgeRepoRef {
        forge,
        base_url: base_url.into(),
        owner: "acme".into(),
        repo: "widget".into(),
    }
}

fn fixture(raw: &str) -> Value {
    serde_json::from_str(raw).expect("fixture is JSON")
}

fn time(day: u32, hour: u32, minute: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 11, day, hour, minute, 0)
        .single()
        .expect("valid time")
}

fn ended(summary: &ForgePrSummary) -> (ForgePrState, Option<DateTime<Utc>>, Option<DateTime<Utc>>) {
    (summary.state, summary.merged_at, summary.closed_at)
}

#[test]
fn github_reports_merge_and_close_times() {
    let repo = repo(ForgeKind::GitHub, "https://github.com");
    let merged = crate::github::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/github_merged.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&merged),
        (
            ForgePrState::Merged,
            Some(time(21, 10, 0)),
            Some(time(21, 10, 0))
        )
    );
    let closed = crate::github::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/github_closed.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&closed),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
    // A reopened PR carries no end time, so nothing settles on its old close.
    let reopened = crate::github::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/github_reopened.json"
        )),
    )
    .expect("summary");
    assert_eq!(ended(&reopened), (ForgePrState::Open, None, None));
}

#[test]
fn github_search_rows_report_merges_and_closes() {
    let repo = repo(ForgeKind::GitHub, "https://github.com");
    // A search row is an issue: a merged PR stays `closed` there, and the
    // merge shows only as `pull_request.merged_at`.
    let merged = crate::github::map_search_item(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/github_search_merged.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&merged),
        (
            ForgePrState::Merged,
            Some(time(21, 10, 0)),
            Some(time(21, 10, 0))
        )
    );
    let mut raw = fixture(include_str!(
        "../tests/fixtures/pr_end_times/github_search_closed.json"
    ));
    let closed = crate::github::map_search_item(&repo, &raw).expect("summary");
    assert_eq!(
        ended(&closed),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
    // A row with no close time falls back to its last update.
    raw.as_object_mut().expect("object").remove("closed_at");
    let fallback = crate::github::map_search_item(&repo, &raw).expect("summary");
    assert_eq!(
        ended(&fallback),
        (ForgePrState::Closed, None, Some(time(22, 8, 20)))
    );
}

#[test]
fn gitlab_reports_merge_and_close_times() {
    let repo = repo(ForgeKind::GitLab, "https://gitlab.com");
    let merged = crate::gitlab::map_mr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/gitlab_merged.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&merged),
        (ForgePrState::Merged, Some(time(21, 10, 0)), None)
    );
    let closed = crate::gitlab::map_mr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/gitlab_closed.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&closed),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
}

#[test]
fn gitea_reports_merge_and_close_times() {
    let repo = repo(ForgeKind::Gitea, "https://gitea.example.com");
    let merged = crate::gitea::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/gitea_merged.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&merged),
        (
            ForgePrState::Merged,
            Some(time(21, 10, 0)),
            Some(time(21, 10, 0))
        )
    );
    let closed = crate::gitea::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/gitea_closed.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&closed),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
}

#[test]
fn bitbucket_falls_back_to_the_last_update() {
    let repo = repo(ForgeKind::Bitbucket, "https://bitbucket.org");
    let merged = crate::bitbucket::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/bitbucket_merged.json"
        )),
    )
    .expect("summary");
    assert_eq!(merged.state, ForgePrState::Merged);
    assert_eq!(merged.merged_at, Some(merged.updated_at));
    assert_eq!(merged.closed_at, None);
    let declined = crate::bitbucket::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/bitbucket_declined.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&declined),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
}

#[test]
fn azure_reports_the_closed_date_as_the_end() {
    let repo = repo(ForgeKind::AzureDevOps, "https://dev.azure.com/acme");
    let completed = crate::azure::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/azure_completed.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&completed),
        (ForgePrState::Merged, Some(time(21, 10, 0)), None)
    );
    let abandoned = crate::azure::map_pr_summary(
        &repo,
        &fixture(include_str!(
            "../tests/fixtures/pr_end_times/azure_abandoned.json"
        )),
    )
    .expect("summary");
    assert_eq!(
        ended(&abandoned),
        (ForgePrState::Closed, None, Some(time(22, 8, 15)))
    );
}

#[test]
fn an_ended_pr_without_a_time_falls_back_and_an_open_one_has_none() {
    use crate::common::end_times;
    let updated = time(23, 0, 0);
    assert_eq!(
        end_times(ForgePrState::Merged, None, None, updated),
        (Some(updated), None)
    );
    assert_eq!(
        end_times(ForgePrState::Closed, None, None, updated),
        (None, Some(updated))
    );
    // A reopened PR the forge still reports an old close time for is open.
    assert_eq!(
        end_times(ForgePrState::Open, None, Some(time(1, 0, 0)), updated),
        (None, None)
    );
    assert_eq!(
        end_times(ForgePrState::Draft, None, None, updated),
        (None, None)
    );
}

#[test]
fn an_older_payload_without_end_times_still_parses() {
    let mut value = serde_json::to_value(
        crate::github::map_pr_summary(
            &repo(ForgeKind::GitHub, "https://github.com"),
            &fixture(include_str!(
                "../tests/fixtures/pr_end_times/github_merged.json"
            )),
        )
        .expect("summary"),
    )
    .expect("serialises");
    let object = value.as_object_mut().expect("object");
    object.remove("merged_at");
    object.remove("closed_at");
    let parsed: ForgePrSummary = serde_json::from_value(value).expect("older payload parses");
    assert_eq!(parsed.merged_at, None);
    assert_eq!(parsed.closed_at, None);
}
