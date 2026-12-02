//! Stable, non-secret keys for accounts (ADR-064).
//!
//! The same account can show up on several machines (each signed in to the
//! same Codex account) and in several sources (a local CLI and a proxy
//! credential). The daemon lists it once by comparing
//! [`h4rn_protocol::AccountLimit::identity`], which every reader fills in
//! with one of the keys below. Each is a SHA-256 over the identifying value,
//! never the value itself, so a key, token or email never leaves the host in
//! the identity.
//!
//! - An email-backed account is `<family>:email:<sha256(lowercased email)>`.
//!   The family folds the names one product goes by (`claude-code` and
//!   `claude` are one, `codex` is `openai`), so a local CLI and a proxy
//!   credential agree.
//! - A Codex account in a ChatGPT workspace adds
//!   `/workspace:<sha256(account id)>`: two workspaces of one email are two
//!   allowances.
//! - OpenCode Go has no email: `opencode-go:key:<sha256("opencode-go\0"+key)>`.
//! - An Antigravity (Google) account is
//!   `antigravity:account:<sha256("google-account\0"+userinfo id)>` on every
//!   path, local or proxy; its email key stands in only when `userinfo`
//!   cannot be read.

use sha2::{Digest, Sha256};

/// Separates an email identity from its ChatGPT workspace.
pub const WORKSPACE_SEPARATOR: &str = "/workspace:";

/// The product family a provider name belongs to, so a local CLI and a
/// proxy credential of one product compare equal.
pub fn provider_family(provider: &str) -> String {
    let provider = provider.trim().to_ascii_lowercase();
    match provider.as_str() {
        "claude" | "claude-code" | "claude_code" | "anthropic" => "claude".into(),
        "codex" | "openai" | "chatgpt" => "openai".into(),
        "opencode-go" | "opencode_go" => "opencode-go".into(),
        _ => provider,
    }
}

/// `<family>:email:<hash>` for an account named by `email`, or `None` when
/// `email` is not an address.
pub fn email_identity(provider: &str, email: &str) -> Option<String> {
    let email = email.trim().to_lowercase();
    let (user, domain) = email.split_once('@')?;
    if user.is_empty() || domain.is_empty() {
        return None;
    }
    Some(format!(
        "{}:email:{}",
        provider_family(provider),
        sha256_hex(email.as_bytes())
    ))
}

/// Adds a ChatGPT workspace (account id) to a Codex identity.
pub fn with_workspace(identity: String, workspace: Option<&str>) -> String {
    match workspace.map(str::trim).filter(|id| !id.is_empty()) {
        Some(workspace) => format!(
            "{identity}{WORKSPACE_SEPARATOR}{}",
            sha256_hex(workspace.as_bytes())
        ),
        None => identity,
    }
}

/// The identity of the Codex account `email` in `workspace`.
pub fn codex_identity(email: &str, workspace: Option<&str>) -> Option<String> {
    email_identity("codex", email).map(|identity| with_workspace(identity, workspace))
}

/// The identity of an OpenCode Go subscription, from the key that reads it.
pub fn opencode_go_identity(key: &str) -> String {
    format!(
        "opencode-go:key:{}",
        sha256_hex(format!("opencode-go\0{}", key.trim()).as_bytes())
    )
}

/// The identity of an Antigravity Google account, from the `id` Google's
/// `userinfo` endpoint reports; it wins over the account's email.
pub fn google_account_identity(user_id: &str) -> String {
    format!(
        "antigravity:account:{}",
        sha256_hex(format!("google-account\0{}", user_id.trim()).as_bytes())
    )
}

/// Lower-case hex SHA-256.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(user: &str) -> String {
        format!("{user}@{}", "example.test")
    }

    #[test]
    fn one_product_is_one_family() {
        assert_eq!(provider_family("Claude-Code"), "claude");
        assert_eq!(provider_family("claude"), "claude");
        assert_eq!(provider_family("codex"), "openai");
        assert_eq!(provider_family("antigravity"), "antigravity");
        assert_eq!(provider_family("gemini-cli"), "gemini-cli");
    }

    #[test]
    fn an_email_identity_ignores_case_and_space_and_hides_the_address() {
        let email = address("Someone");
        let a = email_identity("claude", &format!("  {email} ")).expect("identity");
        let b = email_identity("claude-code", &email.to_lowercase()).expect("identity");
        assert_eq!(a, b);
        assert!(a.starts_with("claude:email:"));
        assert!(!a.contains("someone"));
        assert_ne!(email_identity("codex", &email), Some(a));
        assert_eq!(email_identity("claude", "codex-a.json"), None);
        assert_eq!(email_identity("claude", "@"), None);
    }

    #[test]
    fn a_codex_workspace_splits_one_email_in_two() {
        let email = address("someone");
        let plain = codex_identity(&email, None).expect("identity");
        let one = codex_identity(&email, Some("workspace-one")).expect("identity");
        let two = codex_identity(&email, Some("workspace-two")).expect("identity");
        assert_ne!(one, two);
        assert!(one.starts_with(&format!("{plain}{WORKSPACE_SEPARATOR}")));
        assert_eq!(codex_identity(&email, Some(" ")), Some(plain));
    }

    #[test]
    fn fingerprints_never_carry_the_secret() {
        let key = ["sk", "test", "0123456789"].join("-");
        let identity = opencode_go_identity(&key);
        assert!(!identity.contains(&key));
        assert_eq!(identity, opencode_go_identity(&format!(" {key}\n")));
        assert_eq!(
            identity,
            format!(
                "opencode-go:key:{}",
                sha256_hex(format!("opencode-go\0{key}").as_bytes())
            )
        );
        let google = google_account_identity("1234567890");
        assert!(google.starts_with("antigravity:account:"));
        assert!(!google.contains("1234567890"));
    }
}
