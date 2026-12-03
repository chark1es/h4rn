//! The daemon's secret store for CLIProxyAPI keys (ADR-016).
//!
//! The OS keychain is used when a credential store is available; headless hosts
//! fall back to an encrypted `0600` file under the proxy data directory. The
//! profile metadata file never contains a key, and this module never logs one:
//! diagnostics name the backend, not the value.

use std::path::{Path, PathBuf};

use rein_proxy::{ProxyError, ProxyErrorKind, SecretStore, secret_backend_error};

/// Service name used for OS-keychain entries.
const KEYRING_SERVICE: &str = "dev.rein.proxy";

/// Keychain-first secret storage with an encrypted-file fallback.
#[derive(Clone)]
pub struct DaemonSecretStore {
    dir: PathBuf,
    keyring: bool,
}

impl std::fmt::Debug for DaemonSecretStore {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DaemonSecretStore")
            .field("backend", &self.backend())
            .finish_non_exhaustive()
    }
}

impl DaemonSecretStore {
    /// Opens the store under `dir`, selecting a backend once.
    pub fn open(dir: impl AsRef<Path>) -> Result<Self, ProxyError> {
        let dir = dir.as_ref().to_path_buf();
        crate::config::create_private_dir(&dir).map_err(|_| {
            ProxyError::new(
                ProxyErrorKind::Secret,
                "could not create the proxy secret directory",
            )
        })?;
        Ok(Self::with_keyring(dir, keyring_available()))
    }

    /// Builds a store with an explicit backend, for diagnostics and tests.
    pub fn with_keyring(dir: impl Into<PathBuf>, keyring: bool) -> Self {
        Self {
            dir: dir.into(),
            keyring,
        }
    }

    /// Which backend is in use: `os-keychain` or `encrypted-file`.
    pub fn backend(&self) -> &'static str {
        if self.keyring {
            "os-keychain"
        } else {
            "encrypted-file"
        }
    }

    fn entry(&self, key: &str) -> Result<keyring::Entry, ProxyError> {
        keyring::Entry::new(KEYRING_SERVICE, key).map_err(|_| secret_backend_error("open"))
    }

    fn path(&self, key: &str) -> PathBuf {
        let digest = blake3::hash(key.as_bytes()).to_hex();
        self.dir.join(format!("{digest}.secret"))
    }
}

impl SecretStore for DaemonSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, ProxyError> {
        let keychain = if self.keyring {
            match self.entry(key).map(|entry| entry.get_password()) {
                Ok(Ok(value)) => Keychain::Found(value),
                Ok(Err(keyring::Error::NoEntry)) => Keychain::Absent,
                Ok(Err(_)) | Err(_) => Keychain::Unanswered,
            }
        } else {
            Keychain::Off
        };
        read_outcome(keychain, || {
            rein_transport::read_secret_file(&self.path(key))
                .map_err(|_| secret_backend_error("read"))
        })
    }

    fn set(&self, key: &str, value: &str) -> Result<(), ProxyError> {
        if self.keyring
            && let Ok(entry) = self.entry(key)
            && entry.set_password(value).is_ok()
        {
            return Ok(());
        }
        rein_transport::write_secret_file(&self.path(key), value.as_bytes())
            .map_err(|_| secret_backend_error("write"))
    }

    fn delete(&self, key: &str) -> Result<(), ProxyError> {
        // The file goes either way; a keychain that refused the delete may
        // still hold the secret, so that is reported rather than ignored.
        let mut refused = false;
        if self.keyring {
            match self.entry(key).map(|entry| entry.delete_credential()) {
                Ok(Ok(())) | Ok(Err(keyring::Error::NoEntry)) => {}
                Ok(Err(_)) | Err(_) => refused = true,
            }
        }
        rein_transport::remove_secret_file(&self.path(key))
            .map_err(|_| secret_backend_error("remove"))?;
        if refused {
            return Err(secret_backend_error("remove"));
        }
        Ok(())
    }
}

/// What the OS keychain said about one secret.
#[derive(Debug)]
enum Keychain {
    /// Not in use on this host: the encrypted file is the only store.
    Off,
    /// It holds the secret.
    Found(String),
    /// It answered that it has no such entry.
    Absent,
    /// It could not answer (locked, no service, a platform error).
    Unanswered,
}

/// Decides a read from the keychain's answer and, when that does not settle
/// it, the encrypted file (read only then).
///
/// A keychain that could not answer may well hold the secret, so a file
/// without it is a read error rather than "never stored": callers that act
/// on a missing secret (the proxy store dropping an access key) must not
/// see `None` then.
fn read_outcome(
    keychain: Keychain,
    file: impl FnOnce() -> Result<Option<Vec<u8>>, ProxyError>,
) -> Result<Option<String>, ProxyError> {
    let unanswered = match keychain {
        Keychain::Found(value) => return Ok(Some(value)),
        Keychain::Off | Keychain::Absent => false,
        Keychain::Unanswered => true,
    };
    match file()? {
        Some(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| {
            ProxyError::new(
                ProxyErrorKind::Secret,
                "a stored proxy secret is not valid UTF-8",
            )
            .with_hint("Replace the management or API key on the affected proxy profile")
        }),
        None if unanswered => Err(secret_backend_error("read")),
        None => Ok(None),
    }
}

fn keyring_available() -> bool {
    keyring::Entry::store_status().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(value: Option<&str>) -> impl FnOnce() -> Result<Option<Vec<u8>>, ProxyError> {
        let value = value.map(|value| value.as_bytes().to_vec());
        move || Ok(value)
    }

    #[test]
    fn a_read_is_decided_by_the_keychain_then_the_file() {
        // The keychain's own answer wins, and the file is not read.
        let found = read_outcome(Keychain::Found("from-keychain".into()), || {
            panic!("the file is not read when the keychain has the secret")
        });
        assert_eq!(found.expect("read").as_deref(), Some("from-keychain"));

        // Off or a definite "no entry": the file decides, and nothing is None.
        for keychain in [Keychain::Off, Keychain::Absent] {
            let read = read_outcome(keychain, file(Some("from-file")));
            assert_eq!(read.expect("read").as_deref(), Some("from-file"));
        }
        for keychain in [Keychain::Off, Keychain::Absent] {
            assert_eq!(read_outcome(keychain, file(None)).expect("read"), None);
        }

        // A keychain that could not answer: the file still serves a secret
        // it has, but its absence proves nothing.
        let read = read_outcome(Keychain::Unanswered, file(Some("from-file")));
        assert_eq!(read.expect("read").as_deref(), Some("from-file"));
        let error = read_outcome(Keychain::Unanswered, file(None)).expect_err("unknown");
        assert_eq!(error.kind, ProxyErrorKind::Secret);

        // A file that cannot be read, or holds bytes that are not text, is
        // an error whatever the keychain said short of having the secret.
        let error = read_outcome(Keychain::Absent, || Err(secret_backend_error("read")))
            .expect_err("unreadable file");
        assert_eq!(error.kind, ProxyErrorKind::Secret);
        let error =
            read_outcome(Keychain::Off, || Ok(Some(vec![0xff, 0xfe]))).expect_err("not UTF-8");
        assert!(error.message.contains("UTF-8"));
    }

    fn store() -> (tempfile::TempDir, DaemonSecretStore) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = DaemonSecretStore::with_keyring(dir.path().join("secrets"), false);
        std::fs::create_dir_all(dir.path().join("secrets")).expect("secrets dir");
        (dir, store)
    }

    #[test]
    fn secrets_round_trip_and_delete_through_the_file_backend() {
        let (_dir, store) = store();
        assert_eq!(store.backend(), "encrypted-file");
        assert!(store.get("proxy/proxy_0/api-key").expect("get").is_none());
        store
            .set("proxy/proxy_0/api-key", "sk-secret")
            .expect("set");
        assert_eq!(
            store.get("proxy/proxy_0/api-key").expect("get").as_deref(),
            Some("sk-secret")
        );
        store.delete("proxy/proxy_0/api-key").expect("delete");
        assert!(store.get("proxy/proxy_0/api-key").expect("get").is_none());
        store.delete("proxy/proxy_0/api-key").expect("idempotent");
    }

    #[test]
    fn the_debug_representation_never_contains_a_value() {
        let (_dir, store) = store();
        store.set("k", "sk-must-not-appear").expect("set");
        let rendered = format!("{store:?}");
        assert!(!rendered.contains("sk-must-not-appear"));
        assert!(rendered.contains("encrypted-file"));
    }
}
