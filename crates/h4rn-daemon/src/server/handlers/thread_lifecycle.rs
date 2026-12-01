//! Thread settlement, pins, order and visits (ADR-056).
//!
//! Each request maps onto one [`crate::threads::ThreadManager`] command; the
//! manager writes the stored event and fires the settle hooks (guest links,
//! pull-request watches), so nothing here has side effects of its own.

use h4rn_protocol::{ClientRequest, ProtoError, ResponseBody};
use tokio::task::JoinHandle;

use crate::server::Connection;
use crate::threads::ManagerError;

/// Requests owned by this service.
pub(super) fn matches(request: &ClientRequest) -> bool {
    matches!(
        request,
        ClientRequest::SettleThread { .. }
            | ClientRequest::UnsettleThread { .. }
            | ClientRequest::PinThread { .. }
            | ClientRequest::UnpinThread { .. }
            | ClientRequest::ReorderPinnedThread { .. }
            | ClientRequest::ReorderActiveThread { .. }
            | ClientRequest::SetThreadAutoSettle { .. }
            | ClientRequest::VisitThread { .. }
            | ClientRequest::GetThreadLifecycleSettings
            | ClientRequest::SetThreadLifecycleSettings { .. }
    )
}

/// Handles one lifecycle request.
pub(super) async fn handle(
    conn: &Connection,
    request: ClientRequest,
) -> Result<ResponseBody, ProtoError> {
    let manager = &conn.state.manager;
    let ack = |result: Result<h4rn_protocol::ThreadSummary, ManagerError>| {
        result
            .map(|_| ResponseBody::Ack)
            .map_err(ManagerError::into_proto)
    };
    match request {
        ClientRequest::SettleThread { thread_id } => ack(manager.settle_thread(&thread_id).await),
        ClientRequest::UnsettleThread {
            thread_id,
            restore,
            restore_unsettled_at,
        } => ack(manager
            .unsettle_thread(&thread_id, restore, restore_unsettled_at)
            .await),
        ClientRequest::PinThread {
            thread_id,
            order_key,
        } => ack(manager.pin_thread(&thread_id, order_key).await),
        ClientRequest::UnpinThread { thread_id } => ack(manager.unpin_thread(&thread_id).await),
        ClientRequest::ReorderPinnedThread {
            thread_id,
            order_key,
        } => ack(manager.reorder_pinned_thread(&thread_id, order_key).await),
        ClientRequest::ReorderActiveThread {
            thread_id,
            order_key,
        } => ack(manager.reorder_active_thread(&thread_id, order_key).await),
        ClientRequest::SetThreadAutoSettle { thread_id, enabled } => {
            ack(manager.set_thread_auto_settle(&thread_id, enabled).await)
        }
        ClientRequest::VisitThread { thread_id } => ack(manager.visit_thread(&thread_id).await),
        ClientRequest::GetThreadLifecycleSettings => Ok(ResponseBody::ThreadLifecycleSettings {
            settings: manager.thread_lifecycle_settings().await,
        }),
        ClientRequest::SetThreadLifecycleSettings { settings } => {
            let settings = manager
                .set_thread_lifecycle_settings(settings)
                .await
                .map_err(ManagerError::into_proto)?;
            conn.audit(
                "threads.lifecycle_settings_changed",
                Some("setting"),
                Some("thread_lifecycle"),
                serde_json::to_value(&settings).unwrap_or_default(),
            );
            Ok(ResponseBody::ThreadLifecycleSettings { settings })
        }
        other => Err(crate::server::not_implemented(&other)),
    }
}

/// No transient events: every change is a stored thread event.
pub(super) fn spawn(_conn: &Connection) -> JoinHandle<()> {
    tokio::spawn(async {})
}
