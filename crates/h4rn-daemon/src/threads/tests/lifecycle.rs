//! ADR-056 on a real manager: settle rules and side effects, durable pins and
//! order, automatic messages and snooze, the auto-settle sweep, children,
//! imports and forks, and the `lifecycle_v2` journal migration.

use super::*;

/// Records every thread the settle hooks were told about.
#[derive(Default)]
struct RecordingHook(std::sync::Mutex<Vec<ThreadId>>);

#[async_trait::async_trait]
impl SettleHook for RecordingHook {
    async fn settled(&self, thread_id: &ThreadId) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(thread_id.clone());
    }
}

impl RecordingHook {
    fn seen(&self) -> Vec<ThreadId> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

async fn state_of(manager: &ThreadManager, thread_id: &ThreadId) -> ThreadState {
    manager
        .inner
        .handle(thread_id)
        .await
        .expect("thread")
        .lock()
        .await
        .state
        .clone()
}

async fn finished_thread(
    manager: &ThreadManager,
    events: &mut broadcast::Receiver<WireEvent>,
    workspace: &std::path::Path,
    host: &HostId,
    prompt: &str,
) -> ThreadId {
    let created = manager
        .create_thread(new_thread(host.clone(), workspace, prompt))
        .await
        .expect("create");
    assert_eq!(next_turn_status(events).await, TurnStatus::Completed);
    created.thread_id
}

#[tokio::test]
async fn settle_is_refused_while_a_turn_runs_then_clears_pin_keys_and_snooze() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let (harness, gate) = FakeHarness::new().with_send_gate();
    let manager = open_test_manager(harness, host.clone()).await;
    let hook = Arc::new(RecordingHook::default());
    manager.set_settle_hook(Arc::clone(&hook) as Arc<dyn SettleHook>);
    let mut events = manager.subscribe();
    let created = manager
        .create_thread(new_thread(host.clone(), workspace.path(), "hold"))
        .await
        .expect("create");
    let thread_id = created.thread_id;

    let refused = manager
        .settle_thread(&thread_id)
        .await
        .expect_err("a running turn cannot settle");
    assert!(
        matches!(&refused, ManagerError::Conflict(message) if message.contains("turn is running")),
        "{refused:?}"
    );
    assert!(hook.seen().is_empty());

    gate.release();
    assert_eq!(next_turn_status(&mut events).await, TurnStatus::Completed);
    manager
        .pin_thread(&thread_id, Some("m".into()))
        .await
        .expect("pin");
    manager
        .snooze(
            &thread_id,
            Some(manager.now() + chrono::TimeDelta::hours(1)),
        )
        .await
        .expect("snooze");

    let summary = manager.settle_thread(&thread_id).await.expect("settle");
    assert_eq!(summary.tab, ThreadTab::Settled);
    assert_eq!(
        summary.lifecycle.section,
        Some(h4rn_protocol::ThreadSection::Settled)
    );
    assert!(summary.placed_by_user);
    let state = state_of(&manager, &thread_id).await;
    assert!(state.is_settled());
    assert_eq!(state.pinned_at, None);
    assert_eq!(state.pin_order_key, None);
    assert_eq!(state.active_order_key, None);
    assert_eq!(state.snoozed_until, None);
    assert_eq!(
        hook.seen(),
        vec![thread_id.clone()],
        "the guest link and watches end"
    );

    // The next message brings it back to Active.
    manager
        .send_message(&thread_id, "again".into(), Vec::new())
        .await
        .expect("send");
    let state = state_of(&manager, &thread_id).await;
    assert_eq!(state.settled_override, None);
    assert!(state.unsettled_at.is_some());
    manager.shutdown().await;
}

#[tokio::test]
async fn settle_is_refused_while_an_approval_waits() {
    use h4rn_harness::HarnessEvent;
    use h4rn_protocol::{ApprovalKind, ApprovalOption};

    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let harness = FakeHarness::with_events(vec![HarnessEvent::ApprovalRequested {
        approval_id: "appr_1".into(),
        kind: ApprovalKind::Command,
        prompt: "Run `ls`?".into(),
        options: vec![ApprovalOption {
            id: "go".into(),
            label: "Go".into(),
        }],
    }]);
    let manager = open_test_manager(harness, host.clone()).await;
    let created = manager
        .create_thread(new_thread(host.clone(), workspace.path(), "ask"))
        .await
        .expect("create");
    let handle = manager
        .inner
        .handle(&created.thread_id)
        .await
        .expect("handle");
    assert!(
        wait_until(|| handle
            .try_lock()
            .map(|record| record.state.pending_approval)
            .unwrap_or(false))
        .await,
        "the approval arrives"
    );
    let refused = manager
        .settle_thread(&created.thread_id)
        .await
        .expect_err("an approval holds the thread");
    assert!(
        matches!(&refused, ManagerError::Conflict(message) if message.contains("approval")),
        "{refused:?}"
    );
    // A snooze is refused too: the approval would wake it at once.
    let snooze = manager
        .snooze(
            &created.thread_id,
            Some(manager.now() + chrono::TimeDelta::hours(1)),
        )
        .await;
    assert!(
        matches!(snooze, Err(ManagerError::Conflict(_))),
        "{snooze:?}"
    );
    // The legacy move still settles, as it always could.
    let summary = manager
        .set_thread_tab(&created.thread_id, ThreadTab::Settled, false)
        .await
        .expect("legacy settle");
    assert_eq!(
        summary.lifecycle.settled_override,
        Some(h4rn_protocol::SettledOverride::Settled)
    );
    manager.shutdown().await;
}

#[tokio::test]
async fn pins_and_order_keys_survive_a_restart() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let journal_path = workspace.path().join("journal.sqlite");
    let journal: Arc<dyn Journal> = Arc::new(
        SqliteJournal::connect(&journal_path)
            .await
            .expect("journal"),
    );
    let manager =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    let mut events = manager.subscribe();
    let pinned = finished_thread(&manager, &mut events, workspace.path(), &host, "pin me").await;
    let ordered = finished_thread(&manager, &mut events, workspace.path(), &host, "order").await;

    manager
        .pin_thread(&pinned, Some("m".into()))
        .await
        .expect("pin");
    manager
        .reorder_pinned_thread(&pinned, "f".into())
        .await
        .expect("reorder pinned");
    manager
        .reorder_active_thread(&ordered, "q".into())
        .await
        .expect("reorder active");
    assert!(matches!(
        manager.reorder_active_thread(&pinned, "q".into()).await,
        Err(ManagerError::Conflict(_))
    ));
    assert!(matches!(
        manager.reorder_pinned_thread(&ordered, "q".into()).await,
        Err(ManagerError::Conflict(_))
    ));
    assert!(matches!(
        manager.pin_thread(&ordered, Some("Bad".into())).await,
        Err(ManagerError::InvalidRequest(_))
    ));
    assert!(matches!(
        manager.reorder_active_thread(&ordered, "ba".into()).await,
        Err(ManagerError::InvalidRequest(_))
    ));
    // Another turn does not end a durable pin.
    manager
        .send_message(&pinned, "more".into(), Vec::new())
        .await
        .expect("send");
    assert_eq!(next_turn_status(&mut events).await, TurnStatus::Completed);
    manager.shutdown().await;
    drop(manager);

    let reopened =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    let pin = state_of(&reopened, &pinned).await;
    assert!(pin.pinned_at.is_some());
    assert_eq!(pin.pin_order_key.as_deref(), Some("f"));
    let summary = reopened.thread_summary(&pinned).await.expect("summary");
    assert!(summary.pinned);
    assert_eq!(
        summary.lifecycle.section,
        Some(h4rn_protocol::ThreadSection::Pinned)
    );
    assert_eq!(
        state_of(&reopened, &ordered)
            .await
            .active_order_key
            .as_deref(),
        Some("q")
    );

    let unpinned = reopened.unpin_thread(&pinned).await.expect("unpin");
    assert!(!unpinned.pinned);
    assert_eq!(unpinned.lifecycle.pin_order_key, None);
    reopened.shutdown().await;
}

#[tokio::test]
async fn an_automatic_message_does_not_end_a_snooze_but_a_typed_one_does() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let manager = open_test_manager(FakeHarness::new(), host.clone()).await;
    let mut events = manager.subscribe();
    let thread_id =
        finished_thread(&manager, &mut events, workspace.path(), &host, "snooze me").await;
    let until = manager.now() + chrono::TimeDelta::hours(1);
    manager
        .snooze(&thread_id, Some(until))
        .await
        .expect("snooze");

    manager
        .send_automatic_message(&thread_id, "scheduled".into(), Vec::new(), None, None)
        .await
        .expect("automatic send");
    assert_eq!(next_turn_status(&mut events).await, TurnStatus::Completed);
    let state = state_of(&manager, &thread_id).await;
    assert_eq!(state.snoozed_until, Some(until), "the snooze is kept");
    assert!(h4rn_core::effective_snoozed(&state, manager.now()));
    assert!(state.last_user_message_at.is_some());
    assert_ne!(
        state.last_user_authored_at, state.last_user_message_at,
        "an automatic message is not one the person typed"
    );

    manager
        .send_message(&thread_id, "typed".into(), Vec::new())
        .await
        .expect("send");
    let state = state_of(&manager, &thread_id).await;
    assert_eq!(state.snoozed_until, None, "a typed message ends the snooze");
    assert!(state.last_snooze_wake_at.is_some());
    manager.shutdown().await;
}

#[tokio::test]
async fn the_sweep_settles_after_n_days_and_respects_an_explicit_unsettle() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let clock = Arc::new(ManualClock::new());
    let journal: Arc<dyn Journal> = Arc::new(SqliteJournal::in_memory().await.expect("journal"));
    let manager = open_test_manager_with_clock(
        FakeHarness::new(),
        host.clone(),
        journal,
        Some(Arc::clone(&clock) as Arc<dyn Clock>),
    )
    .await;
    let hook = Arc::new(RecordingHook::default());
    manager.set_settle_hook(Arc::clone(&hook) as Arc<dyn SettleHook>);
    let mut events = manager.subscribe();
    let thread_id = finished_thread(&manager, &mut events, workspace.path(), &host, "idle").await;
    let completed_at = state_of(&manager, &thread_id)
        .await
        .last_turn_completed_at
        .expect("completed");

    clock.advance(chrono::TimeDelta::days(7) - chrono::TimeDelta::minutes(1));
    manager.inner.sweep_settlement().await;
    assert!(
        !state_of(&manager, &thread_id).await.is_settled(),
        "not yet"
    );

    clock.advance(chrono::TimeDelta::minutes(2));
    manager.inner.sweep_settlement().await;
    let state = state_of(&manager, &thread_id).await;
    assert!(state.is_settled(), "seven days passed");
    assert_eq!(state.settled_at, Some(completed_at), "backdated");
    assert_eq!(hook.seen(), vec![thread_id.clone()]);

    // An explicit un-settle is an override the sweep never overrides.
    manager
        .unsettle_thread(&thread_id, false, None)
        .await
        .expect("unsettle");
    clock.advance(chrono::TimeDelta::days(30));
    manager.inner.sweep_settlement().await;
    let state = state_of(&manager, &thread_id).await;
    assert_eq!(
        state.settled_override,
        Some(h4rn_protocol::SettledOverride::Active)
    );

    // Never keeps a thread out even without an override.
    let never = finished_thread(&manager, &mut events, workspace.path(), &host, "keep").await;
    manager
        .set_thread_auto_settle(&never, false)
        .await
        .expect("never");
    clock.advance(chrono::TimeDelta::days(30));
    manager.inner.sweep_settlement().await;
    assert!(!state_of(&manager, &never).await.is_settled());

    // The machine setting Never stops the sweep for every thread.
    let other = finished_thread(&manager, &mut events, workspace.path(), &host, "other").await;
    manager
        .set_thread_lifecycle_settings(h4rn_protocol::ThreadLifecycleSettings {
            auto_settle_after_days: None,
            ..Default::default()
        })
        .await
        .expect("settings");
    clock.advance(chrono::TimeDelta::days(30));
    manager.inner.sweep_settlement().await;
    assert!(!state_of(&manager, &other).await.is_settled());
    assert!(matches!(
        manager
            .set_thread_lifecycle_settings(h4rn_protocol::ThreadLifecycleSettings {
                auto_settle_after_days: Some(0),
                ..Default::default()
            })
            .await,
        Err(ManagerError::InvalidRequest(_))
    ));
    manager.shutdown().await;
}

#[tokio::test]
async fn a_subagent_child_settles_with_its_parent() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let manager = open_test_manager(FakeHarness::new(), host.clone()).await;
    let mut events = manager.subscribe();
    let parent = finished_thread(&manager, &mut events, workspace.path(), &host, "parent").await;
    let mut child_request = new_thread(host.clone(), workspace.path(), "child");
    child_request.parent_thread_id = Some(parent.clone());
    let child = manager
        .create_thread(child_request)
        .await
        .expect("child")
        .thread_id;
    assert_eq!(next_turn_status(&mut events).await, TurnStatus::Completed);

    manager.inner.sweep_settlement().await;
    assert!(
        !state_of(&manager, &child).await.is_settled(),
        "a child never settles on its own clock"
    );
    manager.settle_thread(&parent).await.expect("settle parent");
    manager.inner.sweep_settlement().await;
    let child_state = state_of(&manager, &child).await;
    assert!(
        child_state.is_settled(),
        "the child settles with its parent"
    );
    manager.shutdown().await;
}

#[tokio::test]
async fn an_import_lands_settled_and_a_fork_lands_active() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let journal: Arc<dyn Journal> = Arc::new(SqliteJournal::in_memory().await.expect("journal"));
    let manager =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    let newest = DateTime::parse_from_rfc3339("2026-08-24T11:59:00Z")
        .expect("time")
        .with_timezone(&Utc);
    assert!(
        manager
            .import_thread(NewImportedThread {
                host: host.clone(),
                harness: HarnessKind::ClaudeCode,
                workspace_path: workspace.path().display().to_string(),
                project_path: None,
                model: "fake-model".into(),
                title: "Imported".into(),
                created_at: newest - chrono::TimeDelta::hours(1),
                last_active: newest,
                resume_id: Some("saved-session".into()),
                source: h4rn_protocol::ImportSource::ClaudeCode,
                source_path: workspace.path().join("saved.jsonl").display().to_string(),
                source_key: "claude_code:saved-session".into(),
                messages: vec![ImportedThreadMessage {
                    role: MessageRole::User,
                    text: "an earlier request".into(),
                    at: newest,
                }],
            })
            .await
            .expect("import")
    );
    let imported = manager
        .list_threads(&ThreadFilter::default())
        .await
        .into_iter()
        .find(|summary| summary.title == "Imported")
        .expect("imported thread");
    assert_eq!(imported.tab, ThreadTab::Settled);
    assert_eq!(imported.lifecycle.settled_at, Some(newest));
    assert!(!imported.unread);

    let mut events = manager.subscribe();
    let source = manager
        .create_thread(new_thread(host.clone(), workspace.path(), "fork me"))
        .await
        .expect("create");
    assert_eq!(next_turn_status(&mut events).await, TurnStatus::Completed);
    let forked = manager
        .fork_thread(&source.thread_id, &source.turn_id)
        .await
        .expect("fork");
    let fork = manager
        .thread_summary(&forked.thread_id)
        .await
        .expect("fork");
    assert_eq!(fork.lifecycle.settled_override, None);
    assert_eq!(
        fork.lifecycle.section,
        Some(h4rn_protocol::ThreadSection::Active)
    );
    assert!(!fork.unread);
    manager.shutdown().await;

    // Both placements are stored: a restart keeps them.
    let reopened =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    let imported_again = reopened
        .thread_summary(&imported.thread_id)
        .await
        .expect("imported");
    assert_eq!(imported_again.tab, ThreadTab::Settled);
    let fork_again = reopened
        .thread_summary(&forked.thread_id)
        .await
        .expect("fork");
    assert_eq!(fork_again.lifecycle.settled_override, None);
    assert!(!fork_again.unread);
    reopened.shutdown().await;
}

#[tokio::test]
async fn visiting_clears_unread_and_writes_nothing_twice() {
    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let manager = open_test_manager(FakeHarness::new(), host.clone()).await;
    let mut events = manager.subscribe();
    let thread_id =
        finished_thread(&manager, &mut events, workspace.path(), &host, "read me").await;
    assert!(
        manager
            .thread_summary(&thread_id)
            .await
            .expect("summary")
            .unread
    );
    let visited = manager.visit_thread(&thread_id).await.expect("visit");
    assert!(!visited.unread);
    let before = manager
        .inner
        .journal
        .read_domain(&thread_id)
        .await
        .expect("domain")
        .len();
    manager.visit_thread(&thread_id).await.expect("visit again");
    let after = manager
        .inner
        .journal
        .read_domain(&thread_id)
        .await
        .expect("domain")
        .len();
    assert_eq!(before, after, "a repeat visit writes nothing");
    manager.shutdown().await;
}

/// A journal written before ADR-056 replays and migrates once.
#[tokio::test]
async fn a_legacy_journal_migrates_to_stored_settlement_once() {
    use crate::journal::ThreadMeta;

    let workspace = tempfile::tempdir().expect("tempdir");
    let host = HostId::new("host_test");
    let journal_path = workspace.path().join("journal.sqlite");
    let journal: Arc<dyn Journal> = Arc::new(
        SqliteJournal::connect(&journal_path)
            .await
            .expect("journal"),
    );
    let now = Utc::now();
    let long_ago = now - chrono::TimeDelta::days(3);
    let recent = now - chrono::TimeDelta::minutes(5);
    let finished = |at: DateTime<Utc>| {
        vec![
            ThreadEvent::MessageReceived {
                source: h4rn_core::MessageSource::User,
                at,
            },
            ThreadEvent::TurnQueued { at },
            ThreadEvent::TurnStarted { at },
            ThreadEvent::TurnCompleted {
                status: TurnStatus::Completed,
                at,
            },
        ]
    };
    let mut threads: Vec<(&str, Vec<ThreadEvent>)> = Vec::new();
    // The 24-hour rule had settled this one.
    threads.push(("th_idle", finished(long_ago)));
    // Acknowledged: settled and read.
    let mut acknowledged = finished(recent);
    acknowledged.push(ThreadEvent::Acknowledge { at: recent });
    threads.push(("th_ack", acknowledged));
    // Moved to Settled by hand.
    let mut moved = finished(recent);
    moved.push(ThreadEvent::ManualMove {
        tab: ThreadTab::Settled,
        pinned: false,
        at: recent,
    });
    threads.push(("th_moved", moved));
    // Done and never acknowledged: Active and unread.
    threads.push(("th_done", finished(recent)));
    // Reopened after an acknowledgement: Active.
    let mut reopened = finished(recent);
    reopened.push(ThreadEvent::Acknowledge { at: recent });
    reopened.push(ThreadEvent::Reopen { at: recent });
    threads.push(("th_reopened", reopened));
    // Pinned in Working long ago: the pin becomes durable.
    let mut pinned = finished(long_ago);
    pinned.push(ThreadEvent::ManualMove {
        tab: ThreadTab::Working,
        pinned: true,
        at: long_ago,
    });
    threads.push(("th_pinned", pinned));
    for (id, events) in &threads {
        let meta = ThreadMeta::for_tests(
            ThreadId::new(*id),
            host.clone(),
            HarnessKind::ClaudeCode,
            long_ago - chrono::TimeDelta::minutes(1),
        );
        journal.upsert_thread(&meta).await.expect("meta");
        journal.append(&meta, events, &[]).await.expect("events");
    }

    let manager =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    let summary = |id: &'static str| {
        let manager = &manager;
        async move {
            manager
                .thread_summary(&ThreadId::new(id))
                .await
                .expect("migrated thread")
        }
    };
    let idle = summary("th_idle").await;
    assert_eq!(idle.tab, ThreadTab::Settled);
    assert_eq!(idle.lifecycle.settled_at, Some(long_ago));
    let ack = summary("th_ack").await;
    assert_eq!(ack.tab, ThreadTab::Settled);
    assert!(!ack.unread);
    assert_eq!(summary("th_moved").await.tab, ThreadTab::Settled);
    let done = summary("th_done").await;
    assert_eq!(done.tab, ThreadTab::Done);
    assert_eq!(
        done.lifecycle.section,
        Some(h4rn_protocol::ThreadSection::Active)
    );
    assert!(done.unread);
    let reopened_summary = summary("th_reopened").await;
    assert_eq!(reopened_summary.tab, ThreadTab::Done);
    let pin = summary("th_pinned").await;
    assert!(pin.pinned);
    assert!(
        !state_of(&manager, &ThreadId::new("th_pinned"))
            .await
            .legacy_pin
    );
    assert!(
        journal
            .migration_applied(crate::thread_lifecycle::LIFECYCLE_V2)
            .await
            .expect("migration row")
    );
    let counts: Vec<usize> = {
        let mut counts = Vec::new();
        for (id, _) in &threads {
            counts.push(
                journal
                    .read_domain(&ThreadId::new(*id))
                    .await
                    .expect("domain")
                    .len(),
            );
        }
        counts
    };
    manager.shutdown().await;
    drop(manager);

    // A second start does not migrate again.
    let again =
        open_test_manager_with_journal(FakeHarness::new(), host.clone(), Arc::clone(&journal))
            .await;
    for ((id, _), count) in threads.iter().zip(counts) {
        assert_eq!(
            journal
                .read_domain(&ThreadId::new(*id))
                .await
                .expect("domain")
                .len(),
            count,
            "{id} was migrated twice"
        );
    }
    assert!(
        again
            .thread_summary(&ThreadId::new("th_pinned"))
            .await
            .expect("pin")
            .pinned
    );
    again.shutdown().await;
}
