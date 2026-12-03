//! This machine's account-limit settings (ADR-065).
//!
//! The setting lives in `<data_dir>/account-limits-settings.json`, beside the
//! rewind and worktree settings. An unreadable file falls back to the
//! defaults (every five minutes) with a warning: a bad preference must not
//! stop the daemon from starting.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

use h4rn_protocol::AccountLimitsSettings;

/// The settings file's name in the data directory.
pub const SETTINGS_FILE: &str = "account-limits-settings.json";

/// Loads and saves [`AccountLimitsSettings`].
pub struct AccountLimitsSettingsStore {
    path: Option<PathBuf>,
    value: RwLock<AccountLimitsSettings>,
    /// Held across a save, from the file write to the in-memory value, so
    /// the value is always the last one written.
    saving: Mutex<()>,
}

/// Names each staging file apart, so two saves never write the same one.
static STAGED: AtomicU64 = AtomicU64::new(0);

impl AccountLimitsSettingsStore {
    /// Opens `<data_dir>/account-limits-settings.json`.
    pub fn open(data_dir: &Path) -> Self {
        let path = data_dir.join(SETTINGS_FILE);
        let value = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(
                    %error,
                    path = %path.display(),
                    "ignoring unreadable account-limit settings; using defaults"
                );
                AccountLimitsSettings::default()
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                AccountLimitsSettings::default()
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    path = %path.display(),
                    "could not read account-limit settings; using defaults"
                );
                AccountLimitsSettings::default()
            }
        };
        Self {
            path: Some(path),
            value: RwLock::new(value),
            saving: Mutex::new(()),
        }
    }

    /// A store that keeps its value in memory only.
    pub fn in_memory() -> Self {
        Self {
            path: None,
            value: RwLock::new(AccountLimitsSettings::default()),
            saving: Mutex::new(()),
        }
    }

    /// The current settings.
    pub fn get(&self) -> AccountLimitsSettings {
        *self
            .value
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Saves `settings`, returning what was saved.
    pub fn set(&self, settings: AccountLimitsSettings) -> Result<AccountLimitsSettings, String> {
        let _saving = self
            .saving
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(path) = &self.path {
            let bytes = serde_json::to_vec_pretty(&settings)
                .map_err(|error| format!("could not encode account-limit settings: {error}"))?;
            write_atomic(path, &bytes)?;
        }
        *self
            .value
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = settings;
        Ok(settings)
    }
}

/// Writes a small settings file through a rename, so a crash never leaves a
/// half-written preference behind.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent folder", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("could not create {}: {error}", parent.display()))?;
    let staged = path.with_file_name(format!(
        ".{SETTINGS_FILE}.{}.{}.tmp",
        std::process::id(),
        STAGED.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut file = std::fs::File::create(&staged)
            .map_err(|error| format!("could not write {}: {error}", staged.display()))?;
        file.write_all(bytes)
            .map_err(|error| format!("could not write {}: {error}", staged.display()))?;
        file.sync_all()
            .map_err(|error| format!("could not flush {}: {error}", staged.display()))?;
    }
    std::fs::rename(&staged, path).map_err(|error| {
        let _ = std::fs::remove_file(&staged);
        format!("could not save {}: {error}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use h4rn_protocol::AccountLimitsInterval;

    use super::*;

    #[test]
    fn the_interval_survives_a_restart_and_a_bad_file_falls_back() {
        let dir = tempfile::tempdir().expect("dir");
        let store = AccountLimitsSettingsStore::open(dir.path());
        assert_eq!(
            store.get().refresh_interval,
            AccountLimitsInterval::FiveMinutes
        );
        store
            .set(AccountLimitsSettings {
                refresh_interval: AccountLimitsInterval::FifteenMinutes,
            })
            .expect("save");
        let reopened = AccountLimitsSettingsStore::open(dir.path());
        assert_eq!(
            reopened.get().refresh_interval,
            AccountLimitsInterval::FifteenMinutes
        );
        std::fs::write(dir.path().join(SETTINGS_FILE), b"{not json").expect("write");
        let broken = AccountLimitsSettingsStore::open(dir.path());
        assert_eq!(
            broken.get().refresh_interval,
            AccountLimitsInterval::FiveMinutes
        );
    }
}
