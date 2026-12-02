//! Account limits on the Usage page (ADR-063, ADR-064): the report, this
//! machine's background-read interval, and the live report frames.

use h4rn_protocol::{ClientRequest, ProtoError, ProtoErrorCode, ResponseBody, ServerFrame, Topic};
use tokio::task::JoinHandle;

use crate::server::Connection;
use crate::server::forward::{
    ForwardConfig, ForwardContext, ForwardFrame, FullPolicy, LagPolicy, forward_loop,
};

/// Requests owned by this service.
pub(super) fn matches(request: &ClientRequest) -> bool {
    matches!(
        request,
        ClientRequest::GetAccountLimits { .. }
            | ClientRequest::GetAccountLimitsSettings
            | ClientRequest::SetAccountLimitsSettings { .. }
    )
}

/// Handles one account-limits request.
pub(super) async fn handle(
    conn: &Connection,
    request: ClientRequest,
) -> Result<ResponseBody, ProtoError> {
    let service = &conn.state.account_limits;
    match request {
        ClientRequest::GetAccountLimits { refresh } => Ok(ResponseBody::AccountLimits {
            report: service.report(refresh).await,
        }),
        ClientRequest::GetAccountLimitsSettings => Ok(ResponseBody::AccountLimitsSettings {
            settings: service.settings(),
        }),
        ClientRequest::SetAccountLimitsSettings { settings } => service
            .set_settings(settings)
            .map(|settings| ResponseBody::AccountLimitsSettings { settings })
            .map_err(|error| {
                ProtoError::new(
                    ProtoErrorCode::Internal,
                    format!("could not save the account-limit settings: {error}"),
                    "Check that the daemon's data folder is writable",
                )
            }),
        other => Err(crate::server::not_implemented(&other)),
    }
}

/// Spawns the report forwarder for one connection.
pub(super) fn spawn(conn: &Connection) -> JoinHandle<()> {
    tokio::spawn(forward_loop(
        conn.state.account_limits.subscribe(),
        ForwardContext::for_connection(conn),
        // Each frame is a whole report, so a missed one is repaired by the
        // next; a slow client skips ahead instead of being dropped.
        ForwardConfig {
            label: "account limits broadcast",
            topic: Some(Topic::Usage),
            lag: LagPolicy::Skip,
            full: FullPolicy::Drop,
        },
        |report, _last| {
            Some(ForwardFrame::transient(ServerFrame::AccountLimitsChanged {
                report,
            }))
        },
    ))
}
