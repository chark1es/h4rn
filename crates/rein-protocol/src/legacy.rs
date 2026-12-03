//! Names left over from before the rename to rein (ADR-066).
//!
//! rein was called h4rn up to 1.3. Installs, pairings, tokens and settings
//! made by h4rn carry over, and the desktop app, daemons, phone and relay
//! update at different times, so a few of the old names stay. Every one of
//! them lives in this module, and each says which kind it is:
//!
//! - **Permanent.** Part of a signature, MAC or hash input, or of a stored
//!   token or file format. Changing it would invalidate existing pairings,
//!   tokens, sessions or encrypted files, so it keeps the old value for good.
//! - **Accepted.** Still read, so an older peer or a value an older version
//!   stored keeps working. New code writes the rein name. The ADR-066 table
//!   says when each fallback can be removed.
//! - **Sent.** Still sent beside, or instead of, the rein name, because an
//!   older peer only understands the old one.

use std::ffi::OsString;

/// The product's former name, for messages that mention it.
pub const LEGACY_NAME: &str = "h4rn";

// ---------------------------------------------------------------------------
// Environment variables (accepted)
// ---------------------------------------------------------------------------

/// Prefix of every rein environment variable.
pub const ENV_PREFIX: &str = "REIN_";

/// Prefix the same variables had before the rename. Accepted.
pub const LEGACY_ENV_PREFIX: &str = "H4RN_";

/// The pre-rename name of a `REIN_*` variable, if it has one.
pub fn legacy_env_name(name: &str) -> Option<String> {
    name.strip_prefix(ENV_PREFIX)
        .map(|rest| format!("{LEGACY_ENV_PREFIX}{rest}"))
}

/// Reads a `REIN_*` variable, falling back to its `H4RN_*` name when unset.
pub fn env_var_os(name: &str) -> Option<OsString> {
    std::env::var_os(name).or_else(|| legacy_env_name(name).and_then(std::env::var_os))
}

/// [`env_var_os`] as UTF-8; a value that is not UTF-8 reads as unset.
pub fn env_var(name: &str) -> Option<String> {
    env_var_os(name).and_then(|value| value.into_string().ok())
}

/// Pairs of (legacy, rein) names for every `H4RN_*` variable that is set
/// while its `REIN_*` counterpart is not.
pub fn legacy_env_to_promote() -> Vec<(OsString, OsString)> {
    legacy_env_to_promote_in(&std::env::vars_os().collect::<Vec<_>>())
}

/// [`legacy_env_to_promote`] over a given environment. A service that sets
/// both names (rein's units and launch agents do, for a 1.3 rollback) yields
/// nothing, so it logs no deprecation warning. Names compare the way the
/// platform does: case-insensitively on Windows (`rein_data_dir` set in
/// PowerShell is `REIN_DATA_DIR`), exactly elsewhere.
pub fn legacy_env_to_promote_in(vars: &[(OsString, OsString)]) -> Vec<(OsString, OsString)> {
    legacy_env_to_promote_with(vars, cfg!(windows))
}

/// [`legacy_env_to_promote_in`] with the name comparison chosen by the
/// caller, so both platform rules can be tested on any host.
fn legacy_env_to_promote_with(
    vars: &[(OsString, OsString)],
    case_insensitive: bool,
) -> Vec<(OsString, OsString)> {
    let same = |a: &str, b: &str| {
        if case_insensitive {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    let mut pairs = Vec::new();
    for (key, _) in vars {
        let Some(name) = key.to_str() else {
            continue;
        };
        let Some(head) = name.get(..LEGACY_ENV_PREFIX.len()) else {
            continue;
        };
        if !same(head, LEGACY_ENV_PREFIX) {
            continue;
        }
        let rest = &name[LEGACY_ENV_PREFIX.len()..];
        if rest.is_empty() {
            continue;
        }
        let new = format!("{ENV_PREFIX}{rest}");
        let already_set = vars
            .iter()
            .any(|(other, _)| other.to_str().is_some_and(|other| same(other, &new)));
        if !already_set {
            pairs.push((key.clone(), OsString::from(new)));
        }
    }
    pairs.sort();
    pairs
}

/// Copies every set `H4RN_*` variable to its unset `REIN_*` name.
///
/// A process calls this once, first thing in `main`, so every later read of a
/// `REIN_*` variable (clap's `env`, `option_env`-free runtime reads, child
/// processes) sees a value set under the old name. A `REIN_*` value always
/// wins. Returns the legacy names that were copied, so the caller can log one
/// deprecation warning per name once logging is up (names only, never
/// values).
///
/// # Safety
///
/// Mutates the process environment: call it before any other thread exists
/// (`std::env::set_var`'s contract).
pub unsafe fn promote_legacy_env() -> Vec<String> {
    let mut promoted = Vec::new();
    for (legacy, new) in legacy_env_to_promote() {
        // The platform lookup is the authority on whether the rein name is
        // set (case-insensitive on Windows); the enumeration above already
        // agrees, this keeps it so whatever the enumeration's spelling.
        if std::env::var_os(&new).is_some() {
            continue;
        }
        if let Some(value) = std::env::var_os(&legacy) {
            // SAFETY: the caller guarantees no other thread exists yet.
            unsafe { std::env::set_var(&new, value) };
            promoted.push(legacy.to_string_lossy().into_owned());
        }
    }
    promoted
}

/// The log line for a promoted variable. Names only, never the value.
pub fn env_deprecation_message(legacy: &str) -> String {
    // Windows names may arrive in any case (`h4rn_bind`).
    let new = match legacy.get(..LEGACY_ENV_PREFIX.len()) {
        Some(head) if head.eq_ignore_ascii_case(LEGACY_ENV_PREFIX) => {
            format!("{ENV_PREFIX}{}", &legacy[LEGACY_ENV_PREFIX.len()..])
        }
        _ => legacy.to_owned(),
    };
    format!(
        "{legacy} is deprecated; rename it to {new} (rein reads {legacy} only while {new} is unset)"
    )
}

/// A `tracing` filter directive with 1.x crate targets (`h4rn_daemon=debug`)
/// renamed to the 2.x ones, so a `RUST_LOG` or `REIN_LOG` kept from 1.x still
/// selects the same logs.
pub fn log_directive(directive: &str) -> String {
    directive
        .split(',')
        .map(|part| match part.trim_start().strip_prefix("h4rn_") {
            Some(rest) => format!("rein_{rest}"),
            None => part.to_owned(),
        })
        .collect::<Vec<_>>()
        .join(",")
}

// ---------------------------------------------------------------------------
// Deep links (accepted)
// ---------------------------------------------------------------------------

/// The app's URL scheme.
pub const SCHEME: &str = "rein";

/// The scheme h4rn 1.x registered and printed in pairing links, QR codes and
/// the OAuth redirect (`h4rn://pair`, `h4rn://connect`, `h4rn://callback`).
/// Still registered and accepted.
pub const LEGACY_SCHEME: &str = "h4rn";

/// Whether `scheme` (without `://`) is one of the app's schemes.
pub fn is_app_scheme(scheme: &str) -> bool {
    scheme.eq_ignore_ascii_case(SCHEME) || scheme.eq_ignore_ascii_case(LEGACY_SCHEME)
}

/// The same link with the rein scheme when it used the legacy one.
pub fn with_current_scheme(link: &str) -> std::borrow::Cow<'_, str> {
    let prefix = format!("{LEGACY_SCHEME}://");
    match link.get(..prefix.len()) {
        Some(head) if head.eq_ignore_ascii_case(&prefix) => {
            std::borrow::Cow::Owned(format!("{SCHEME}://{}", &link[prefix.len()..]))
        }
        _ => std::borrow::Cow::Borrowed(link),
    }
}

// ---------------------------------------------------------------------------
// HTTP headers between the app, daemons and relay (accepted and sent)
// ---------------------------------------------------------------------------

/// DPoP proof header.
pub const PROOF_HEADER: &str = "x-rein-proof";
/// DPoP proof timestamp header.
pub const TIMESTAMP_HEADER: &str = "x-rein-timestamp";
/// DPoP proof nonce header.
pub const NONCE_HEADER: &str = "x-rein-nonce";
/// The relay's machine-list filter marker.
pub const MACHINES_FILTER_HEADER: &str = "x-rein-machine-filter";

/// The proof header a 1.x relay requires. Accepted and sent: a relay accepts
/// both names, and senders keep sending this one because a relay's version
/// is not known up front (a browser cannot send `x-rein-*` to a 1.x relay at
/// all; its CORS preflight only allows `x-h4rn-*`).
pub const LEGACY_PROOF_HEADER: &str = "x-h4rn-proof";
/// See [`LEGACY_PROOF_HEADER`].
pub const LEGACY_TIMESTAMP_HEADER: &str = "x-h4rn-timestamp";
/// See [`LEGACY_PROOF_HEADER`].
pub const LEGACY_NONCE_HEADER: &str = "x-h4rn-nonce";
/// The machine-list filter marker a 1.x relay sends. Accepted, and sent
/// beside the new one so a 1.x app still sees a filtered list as filtered.
pub const LEGACY_MACHINES_FILTER_HEADER: &str = "x-h4rn-machine-filter";

// ---------------------------------------------------------------------------
// Push payloads (accepted and sent)
// ---------------------------------------------------------------------------

/// The data key that marks a push as an agent alert.
pub const ALERT_FIELD: &str = "rein_alert";

/// The same marker as 1.x phones read it. The relay sends both keys, and the
/// phone accepts either, so any relay and phone version pair works.
pub const LEGACY_ALERT_FIELD: &str = "h4rn_alert";

// ---------------------------------------------------------------------------
// Signature, MAC and hash inputs; stored token formats (permanent)
// ---------------------------------------------------------------------------

/// DPoP proof domain separator: the first line of every signed proof.
pub const LEGACY_DPOP_DOMAIN: &str = "h4rn-dpop-v1";

/// Noise handshake prologue prefix of the encrypted transport.
pub const LEGACY_TRANSPORT_PROLOGUE: &[u8] = b"h4rn-transport/1";

/// BLAKE3 derive-key context of the pairing short authentication string.
pub const LEGACY_SAS_CONTEXT: &str = "h4rn pairing short authentication string v1";

/// Prefix of an encoded device identity, stored by every paired client.
pub const LEGACY_IDENTITY_PREFIX: &str = "h4rn-id-1";

/// Prefix of an encrypted secret file (`<prefix>:<nonce>:<ciphertext>`).
pub const LEGACY_ENCRYPTED_PREFIX: &str = "h4rn-encv1";

/// AEAD associated data of an encrypted secret file.
pub const LEGACY_SECRET_AAD: &[u8] = b"h4rn-secret-v1";

/// Prefix of a stored transport resume ticket.
pub const LEGACY_RESUME_PREFIX: &str = "h4rn-resume-1";

/// The relay's pairing-secret hash domain.
pub const LEGACY_CONNECT_PAIRING_SECRET_DOMAIN: &[u8] = b"h4rn-connect/pairing-secret/v1\0";
/// The relay's refresh-token hash domain.
pub const LEGACY_CONNECT_REFRESH_DOMAIN: &[u8] = b"h4rn-connect/refresh-token/v1\0";
/// The relay's envelope encryption associated data.
pub const LEGACY_CONNECT_ENVELOPE_AAD: &[u8] = b"h4rn-connect/envelope/v1\0";
/// The relay's pairing-code hash domain.
pub const LEGACY_CONNECT_PAIRING_CODE_DOMAIN: &[u8] = b"h4rn-connect/pairing-code/v1\0";
/// Prefix of the associated data that binds a stored skill bundle.
pub const LEGACY_CONNECT_SKILL_AAD_PREFIX: &str = "h4rn-connect/skills/";

/// `iss` of every relay access token; checked on every request.
pub const LEGACY_TOKEN_ISSUER: &str = "h4rn-connect";
/// `aud` of every relay access token; checked on every request.
pub const LEGACY_TOKEN_AUDIENCE: &str = "h4rn";

/// The daemon's OAuth access-token prefix, stored by outside MCP clients.
pub const LEGACY_OAUTH_ACCESS_TOKEN_PREFIX: &str = "h4rn_at_";
/// The daemon's OAuth refresh-token prefix, stored by outside MCP clients.
pub const LEGACY_OAUTH_REFRESH_TOKEN_PREFIX: &str = "h4rn_rt_";
/// The daemon's OAuth authorization-code prefix.
pub const LEGACY_OAUTH_CODE_PREFIX: &str = "h4rn_code_";
/// The daemon's OAuth pending-authorization id prefix.
pub const LEGACY_OAUTH_AUTH_PREFIX: &str = "h4rn_auth_";
/// The daemon's OAuth dynamic client id prefix, stored by outside clients.
pub const LEGACY_OAUTH_CLIENT_PREFIX: &str = "h4rn_client_";
/// The MCP hub's session-token prefix.
pub const LEGACY_MCP_SESSION_TOKEN_PREFIX: &str = "h4rn_mcp_";

/// The guest-link binding cookie. The daemon sets it and the relay only
/// forwards a cookie of exactly this name, so a 1.x daemon behind a 2.x
/// relay (and the reverse) needs the old name on both sides.
pub const LEGACY_GUEST_COOKIE: &str = "h4rn_guest";

/// The handshake two daemons exchange to open an MCP tunnel.
pub const LEGACY_MCP_TUNNEL_HANDSHAKE: &str = "h4rn-mcp-tunnel-1";
/// The JSON key that carries [`LEGACY_MCP_TUNNEL_HANDSHAKE`].
pub const LEGACY_MCP_TUNNEL_KEY: &str = "h4rn_mcp_tunnel";
/// The handshake two daemons exchange to share MCP grants.
pub const LEGACY_MCP_GRANTS_HANDSHAKE: &str = "h4rn-mcp-grants-1";
/// The JSON key that carries [`LEGACY_MCP_GRANTS_HANDSHAKE`].
pub const LEGACY_MCP_GRANTS_KEY: &str = "h4rn_mcp_grants";

/// The `format` written into an installed skill's manifest.
pub const LEGACY_SKILL_MANIFEST_FORMAT: &str = "h4rn-skill-manifest-v1";

// ---------------------------------------------------------------------------
// Names a 1.x daemon wrote to disk or to other tools (accepted)
// ---------------------------------------------------------------------------

/// The MCP hub's server name, and with `__` the prefix of its tool names, as
/// written into agents' configs and stored in thread history.
pub const LEGACY_MCP_SERVER_NAME: &str = "h4rn";

/// The default branch prefix of worktrees and sub-agent branches.
pub const LEGACY_BRANCH_PREFIX: &str = "h4rn/";

/// The managed projects root under the home directory (`~/h4rn`), and the
/// daemon's data directory name under the platform data directory.
pub const LEGACY_APP_DIR: &str = "h4rn";

/// The marker file of a skill the daemon installed.
pub const LEGACY_SKILL_MARKER_FILE: &str = ".h4rn-managed";

/// The prefix of a skill install's staging directory, left behind when an
/// install was interrupted.
pub const LEGACY_SKILL_STAGING_PREFIX: &str = ".h4rn-tmp-";

/// The daemon binary's former name.
pub const LEGACY_DAEMON_BINARY: &str = "h4rnd";

/// Whether `branch` sits under rein's or h4rn's default branch prefix.
pub fn has_managed_branch_prefix(branch: &str, prefix: &str) -> bool {
    branch.starts_with(prefix) || branch.starts_with(LEGACY_BRANCH_PREFIX)
}

// ---------------------------------------------------------------------------
// Stored secrets (accepted)
// ---------------------------------------------------------------------------

/// One stored secret, so the carry-over rule can be tested without a real
/// keychain.
pub trait SecretSlot {
    /// The stored value; `Ok(None)` when there is none.
    fn read(&self) -> Result<Option<String>, String>;
    /// Stores `value`.
    fn write(&self, value: &str) -> Result<(), String>;
    /// Removes the value; a missing one is fine.
    fn remove(&self) -> Result<(), String>;
}

/// The carry-over rule for one secret: read new, else read legacy; on a
/// legacy hit, write new, and delete the legacy copy only after that write
/// succeeded. The value is returned either way.
pub fn carry_over(new: &dyn SecretSlot, legacy: &dyn SecretSlot) -> Result<Option<String>, String> {
    if let Some(value) = new.read()? {
        return Ok(Some(value));
    }
    let Ok(Some(value)) = legacy.read() else {
        return Ok(None);
    };
    if new.write(&value).is_ok() {
        let _ = legacy.remove();
    }
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_env_names_map_one_to_one() {
        assert_eq!(
            legacy_env_name("REIN_DATA_DIR").as_deref(),
            Some("H4RN_DATA_DIR")
        );
        assert_eq!(legacy_env_name("PATH"), None);
        let message = env_deprecation_message("H4RN_BIND");
        assert!(message.contains("H4RN_BIND") && message.contains("REIN_BIND"));
        assert!(env_deprecation_message("h4rn_bind").contains("rename it to REIN_bind"));
    }

    #[test]
    fn a_service_that_sets_both_names_promotes_nothing() {
        let env = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                .collect::<Vec<_>>()
        };
        // rein's units and launch agents set both, for a 1.3 rollback.
        let both = env(&[
            ("REIN_DATA_DIR", "/home/a/.local/share/rein"),
            ("H4RN_DATA_DIR", "/home/a/.local/share/rein"),
            ("REIN_BIND", "127.0.0.1:47800"),
            ("H4RN_BIND", "127.0.0.1:47800"),
        ]);
        assert!(legacy_env_to_promote_in(&both).is_empty());
        // A 1.x unit with only the old names is promoted (and warned about).
        let old = env(&[
            ("H4RN_DATA_DIR", "/srv/d"),
            ("H4RN_", "x"),
            ("PATH", "/bin"),
        ]);
        assert_eq!(
            legacy_env_to_promote_in(&old),
            vec![(
                OsString::from("H4RN_DATA_DIR"),
                OsString::from("REIN_DATA_DIR")
            )]
        );
    }

    #[test]
    fn windows_env_names_compare_case_insensitively() {
        let env = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                .collect::<Vec<_>>()
        };
        // A Windows user kept H4RN_DATA_DIR and set rein_data_dir in
        // PowerShell: Windows reads that as REIN_DATA_DIR, so it wins.
        let mixed = env(&[
            ("H4RN_DATA_DIR", "C:\\old"),
            ("rein_data_dir", "C:\\new"),
            ("h4rn_bind", "127.0.0.1:1"),
        ]);
        assert_eq!(
            legacy_env_to_promote_with(&mixed, true),
            vec![(OsString::from("h4rn_bind"), OsString::from("REIN_bind"))]
        );
        // Elsewhere names are exact: rein_data_dir is a different variable
        // and h4rn_bind is not one of ours.
        assert_eq!(
            legacy_env_to_promote_with(&mixed, false),
            vec![(
                OsString::from("H4RN_DATA_DIR"),
                OsString::from("REIN_DATA_DIR")
            )]
        );
        assert_eq!(
            legacy_env_to_promote_in(&mixed),
            legacy_env_to_promote_with(&mixed, cfg!(windows))
        );
    }

    #[test]
    fn log_directives_follow_the_crate_rename() {
        assert_eq!(
            log_directive("h4rn_daemon=debug,tower_http=info"),
            "rein_daemon=debug,tower_http=info"
        );
        assert_eq!(log_directive("info"), "info");
    }

    #[test]
    fn app_schemes_cover_both_names() {
        assert!(is_app_scheme("rein"));
        assert!(is_app_scheme("h4rn"));
        assert!(is_app_scheme("H4RN"));
        assert!(!is_app_scheme("https"));
        assert_eq!(with_current_scheme("h4rn://pair?x=1"), "rein://pair?x=1");
        assert_eq!(with_current_scheme("rein://pair?x=1"), "rein://pair?x=1");
        assert_eq!(
            with_current_scheme("https://h4rn.example"),
            "https://h4rn.example"
        );
    }

    #[derive(Default)]
    struct Memory {
        value: std::cell::RefCell<Option<String>>,
        refuse_writes: bool,
    }

    impl SecretSlot for Memory {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.value.borrow().clone())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            if self.refuse_writes {
                return Err("refused".into());
            }
            *self.value.borrow_mut() = Some(value.to_owned());
            Ok(())
        }
        fn remove(&self) -> Result<(), String> {
            *self.value.borrow_mut() = None;
            Ok(())
        }
    }

    fn slot(value: Option<&str>, refuse_writes: bool) -> Memory {
        Memory {
            value: std::cell::RefCell::new(value.map(str::to_owned)),
            refuse_writes,
        }
    }

    #[test]
    fn a_legacy_secret_moves_to_the_new_name() {
        let new = slot(None, false);
        let legacy = slot(Some("ghp-fake"), false);
        assert_eq!(
            carry_over(&new, &legacy).unwrap().as_deref(),
            Some("ghp-fake")
        );
        assert_eq!(new.read().unwrap().as_deref(), Some("ghp-fake"));
        assert_eq!(legacy.read().unwrap(), None, "deleted after the write");
    }

    #[test]
    fn a_failed_write_keeps_the_legacy_secret() {
        let new = slot(None, true);
        let legacy = slot(Some("ghp-fake"), false);
        assert_eq!(
            carry_over(&new, &legacy).unwrap().as_deref(),
            Some("ghp-fake")
        );
        assert_eq!(legacy.read().unwrap().as_deref(), Some("ghp-fake"));
    }

    #[test]
    fn the_new_secret_wins_and_the_legacy_one_is_left_alone() {
        let new = slot(Some("current"), false);
        let legacy = slot(Some("stale"), false);
        assert_eq!(
            carry_over(&new, &legacy).unwrap().as_deref(),
            Some("current")
        );
        assert_eq!(legacy.read().unwrap().as_deref(), Some("stale"));
        assert_eq!(
            carry_over(&slot(None, false), &slot(None, false)).unwrap(),
            None
        );
    }

    #[test]
    fn branch_prefix_accepts_the_legacy_one() {
        assert!(has_managed_branch_prefix("rein/sa-1", "rein/"));
        assert!(has_managed_branch_prefix("h4rn/sa-1", "rein/"));
        assert!(!has_managed_branch_prefix("feature/x", "rein/"));
    }
}
