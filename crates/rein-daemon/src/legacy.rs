//! What this daemon carries over from an h4rn 1.x install on the same
//! machine (ADR-066): the environment, the data directory, keychain entries
//! and the background service. Wire names shared with other components live
//! in [`rein_protocol::legacy`].
//!
//! Nothing here deletes data. A legacy directory is moved, never copied and
//! removed; a legacy service is replaced only by `reind service install`.
//! A moved data directory leaves a link at its 1.x path, so a daemon rolled
//! back to 1.x (or paths 1.x stored, such as git's worktree records) still
//! find it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rein_protocol::legacy::{LEGACY_APP_DIR, SecretSlot, carry_over};

use crate::config::APP_DIR;

/// The data-directory lock file. Its name is permanent: a 2.x daemon that
/// falls back to the 1.x directory and a 1.x daemon must exclude each other.
pub const LEGACY_DAEMON_LOCK_FILE: &str = ".h4rn-daemon.lock";

/// The systemd user unit 1.x installed.
pub const LEGACY_UNIT_NAME: &str = "h4rnd.service";

/// The launchd label 1.x installed.
pub const LEGACY_LAUNCHD_LABEL: &str = "dev.h4rn.h4rnd";

/// The macOS log folder 1.x's launch agent wrote to (`~/Library/Logs/h4rn`).
pub const LEGACY_LOG_DIR: &str = LEGACY_APP_DIR;

/// Keychain services 1.x stored secrets under, by their 2.x name.
pub const LEGACY_KEYCHAIN_SERVICES: [(&str, &str); 5] = [
    ("dev.rein.proxy", "dev.h4rn.proxy"),
    ("rein-forge", "h4rn-forge"),
    ("rein-linear", "h4rn-linear"),
    ("rein-text-generation", "h4rn-text-generation"),
    ("rein-mcp", "h4rn-mcp"),
];

/// The 1.x keychain service for a 2.x one, if it had one.
pub fn legacy_keychain_service(service: &str) -> Option<&'static str> {
    LEGACY_KEYCHAIN_SERVICES
        .iter()
        .find(|(new, _)| *new == service)
        .map(|(_, legacy)| *legacy)
}

// ---------------------------------------------------------------------------
// Startup notices
// ---------------------------------------------------------------------------

static NOTICES: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Queues a line to log once tracing is set up.
pub fn notice(message: impl Into<String>) {
    if let Ok(mut notices) = NOTICES.lock() {
        notices.push(message.into());
    }
}

/// Logs and clears the queued notices. Called right after `init_tracing`.
pub fn log_startup_notices() {
    let notices = NOTICES
        .lock()
        .map(|mut notices| std::mem::take(&mut *notices))
        .unwrap_or_default();
    for message in notices {
        tracing::warn!("{message}");
    }
}

/// Copies `H4RN_*` variables to their unset `REIN_*` names and queues one
/// deprecation warning per name.
///
/// # Safety
///
/// Call first thing in `main`, before any thread exists.
pub unsafe fn promote_legacy_env() {
    // SAFETY: forwarded from the caller.
    for name in unsafe { rein_protocol::legacy::promote_legacy_env() } {
        notice(rein_protocol::legacy::env_deprecation_message(&name));
    }
}

// ---------------------------------------------------------------------------
// Data directory
// ---------------------------------------------------------------------------

/// What [`migrate_dir`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirMigration {
    /// There was nothing to carry over.
    Nothing,
    /// Both existed; the new one is used and the legacy one left alone.
    BothExist,
    /// The legacy directory was renamed to the new path.
    Moved,
    /// The legacy directory stays in use; the reason says why.
    KeptLegacy(String),
}

/// The default data directory under `base` (the platform data directory),
/// without changing anything on disk: `<base>/rein`, or `<base>/h4rn` while
/// only that one exists.
pub fn peek_default_data_dir(base: &Path) -> PathBuf {
    peek_moved_dir(&base.join(LEGACY_APP_DIR), &base.join(APP_DIR))
}

/// Where the folder [`resolve_moved_dir`] would use is right now, without
/// changing anything on disk: `legacy` while resolving would move it to `new`
/// (or keep using it), else `new`. Same rule as the move: a missing `new`
/// lets any `legacy` folder through, and an empty `new` gives way only to a
/// `legacy` folder with data in it.
pub fn peek_moved_dir(legacy: &Path, new: &Path) -> PathBuf {
    let legacy_waits =
        legacy_dir_exists(legacy, new) && (!exists(new) || (is_empty_dir(new) && has_data(legacy)));
    if legacy_waits {
        legacy.to_path_buf()
    } else {
        new.to_path_buf()
    }
}

/// Whether `path` is a folder with something in it (following a symlink).
pub fn has_data(path: &Path) -> bool {
    std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_some())
}

/// Whether `path` is a real, empty folder (not a link).
fn is_empty_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) && !has_data(path)
}

/// Resolves the default data directory under `base`, moving a 1.x directory
/// to the new name first when that is safe.
///
/// Returns the directory to use. Never runs two directories at once: when
/// the legacy one cannot be moved it is used as it is.
pub fn resolve_default_data_dir(base: &Path) -> PathBuf {
    resolve_moved_dir(&base.join(LEGACY_APP_DIR), &base.join(APP_DIR))
}

/// The folder h4rn 1.x's macOS `install.sh` launch agent kept its data in,
/// and the one rein's uses: `~/.local/share/h4rn` and `~/.local/share/rein`.
pub fn launchd_installer_dirs(home: &Path) -> (PathBuf, PathBuf) {
    let share = home.join(".local").join("share");
    (share.join(LEGACY_APP_DIR), share.join(APP_DIR))
}

/// Uses `new`, moving `legacy` there first when that is safe (see
/// [`migrate_data_dir`]), and logs what happened.
pub fn resolve_moved_dir(legacy: &Path, new: &Path) -> PathBuf {
    resolve_moved_dir_with(legacy, new, &link_moved_dir)
}

/// [`resolve_moved_dir`] with the link step supplied (see [`migrate_data_dir_with`]).
fn resolve_moved_dir_with(
    legacy: &Path,
    new: &Path,
    link: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> PathBuf {
    let new = new.to_path_buf();
    let legacy = legacy.to_path_buf();
    match migrate_data_dir_with(&legacy, &new, link) {
        DirMigration::Nothing => new,
        DirMigration::BothExist => {
            notice(format!(
                "both {} and the h4rn 1.x folder {} exist; using {} and leaving the old one alone",
                new.display(),
                legacy.display(),
                new.display()
            ));
            new
        }
        DirMigration::Moved => {
            notice(format!(
                "moved the h4rn 1.x data folder {} to {}",
                legacy.display(),
                new.display()
            ));
            new
        }
        DirMigration::KeptLegacy(reason) => {
            notice(format!(
                "using the h4rn 1.x data folder {} as it is ({reason}); it moves to {} on a later start",
                legacy.display(),
                new.display()
            ));
            legacy
        }
    }
}

/// Whether `path` is h4rn 1.x's default data directory under `base`, which
/// 1.x services name explicitly (`H4RN_DATA_DIR=~/.local/share/h4rn`).
pub fn is_legacy_default_data_dir(path: &Path, base: &Path) -> bool {
    path == base.join(LEGACY_APP_DIR)
}

/// Moves a daemon data directory, unless a daemon is still running on it.
///
/// A running 1.x daemon holds the lock file inside it; moving the folder
/// under it would split its files between two paths, so the folder stays.
///
/// After a move, `legacy` becomes a link to `new` ([`link_moved_dir`]). That
/// link is never a second data directory: it is not moved again, and with it
/// in place `new` is the only folder. When the link cannot be made, the move
/// is undone and `legacy` stays in use, so a 1.x rollback never starts on an
/// empty folder.
pub fn migrate_data_dir(legacy: &Path, new: &Path) -> DirMigration {
    migrate_data_dir_with(legacy, new, &link_moved_dir)
}

/// [`migrate_data_dir`] with the link step supplied, so a test can make it fail.
fn migrate_data_dir_with(
    legacy: &Path,
    new: &Path,
    link: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> DirMigration {
    if is_rollback_link(legacy, new) {
        return DirMigration::Nothing;
    }
    // An empty rein folder (an earlier start or install that found no data)
    // must not hide 1.x data: it gives way. `remove_dir` only removes an
    // empty folder, so nothing written meanwhile is lost.
    if is_empty_dir(new) && has_data(legacy) {
        let _ = std::fs::remove_dir(new);
    }
    if exists(new) {
        return if exists(legacy) {
            DirMigration::BothExist
        } else {
            DirMigration::Nothing
        };
    }
    if !exists(legacy) {
        return DirMigration::Nothing;
    }
    match crate::daemon::DataDirLock::acquire(legacy) {
        // Released before the rename: Windows cannot rename a folder that
        // holds an open file.
        Ok(lock) => drop(lock),
        Err(_) => {
            return DirMigration::KeptLegacy("an h4rn daemon is still running on it".to_owned());
        }
    }
    let outcome = migrate_dir(legacy, new);
    if outcome != DirMigration::Moved {
        return outcome;
    }
    let Err(error) = link(legacy, new) else {
        return outcome;
    };
    // Without the link a daemon rolled back to 1.x would start empty, so put
    // the folder back. A junction needs local paths, for example, so a
    // redirected or network folder can rename but not link.
    match std::fs::rename(new, legacy) {
        Ok(()) => DirMigration::KeptLegacy(format!(
            "it could not be left as a link to {} ({error}), so it was not moved",
            new.display()
        )),
        Err(undo) => {
            notice(format!(
                "could not leave a link from {} to {} ({error}) nor move the folder back \
                 ({undo}); an h4rn 1.x daemon started again would not find its data",
                legacy.display(),
                new.display()
            ));
            outcome
        }
    }
}

/// Leaves `legacy` as a link to `new` after the move: a symlink on Unix, a
/// directory junction on Windows (which, unlike a symlink, needs no
/// privilege). A 1.x daemon that `reind update` rolls back, or that
/// `reind update --version 1.3.0` installs, still runs on `<data>/h4rn`, and
/// paths 1.x stored there (git's worktree records among them) keep
/// resolving. Remove with the rest of ADR-066's fallbacks.
pub fn link_moved_dir(legacy: &Path, new: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(new, legacy)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // `mklink` is a cmd builtin; the paths are quoted for cmd, and a
        // Windows path cannot contain `"`.
        let status = std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .raw_arg(format!("\"{}\"", legacy.display()))
            .raw_arg(format!("\"{}\"", new.display()))
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!(
                "mklink /J exited with {status}"
            )))
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (legacy, new);
        Ok(())
    }
}

/// Whether `legacy` is the link a move left behind: a symlink or junction
/// that points at `new`, even when `new` is gone.
pub fn is_rollback_link(legacy: &Path, new: &Path) -> bool {
    let is_link = std::fs::symlink_metadata(legacy).is_ok_and(|meta| meta.file_type().is_symlink());
    if !is_link {
        return false;
    }
    if std::fs::read_link(legacy).is_ok_and(|target| target == new) {
        return true;
    }
    // A junction's target can read back in another spelling (`\\?\C:\...`).
    matches!(
        (std::fs::canonicalize(legacy), std::fs::canonicalize(new)),
        (Ok(resolved), Ok(current)) if resolved == current
    )
}

/// Whether a 1.x data directory is there to carry over: a link the move left
/// behind does not count.
fn legacy_dir_exists(legacy: &Path, new: &Path) -> bool {
    exists(legacy) && !is_rollback_link(legacy, new)
}

/// Renames `legacy` to `new` when only `legacy` exists. Same volume, so the
/// rename is atomic; a failure leaves `legacy` untouched.
pub fn migrate_dir(legacy: &Path, new: &Path) -> DirMigration {
    if exists(new) {
        return if exists(legacy) {
            DirMigration::BothExist
        } else {
            DirMigration::Nothing
        };
    }
    if !exists(legacy) {
        return DirMigration::Nothing;
    }
    if let Some(parent) = new.parent()
        && let Err(error) = std::fs::create_dir_all(parent)
    {
        return DirMigration::KeptLegacy(format!("could not create {}: {error}", parent.display()));
    }
    match std::fs::rename(legacy, new) {
        Ok(()) => DirMigration::Moved,
        Err(error) => DirMigration::KeptLegacy(format!("the move failed: {error}")),
    }
}

fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

// ---------------------------------------------------------------------------
// Keychain
// ---------------------------------------------------------------------------

/// A keychain entry as a [`SecretSlot`].
pub struct KeychainSlot(Option<keyring::Entry>);

impl KeychainSlot {
    /// The entry for `service`/`account`; an entry that cannot be opened
    /// reads as empty.
    pub fn new(service: &str, account: &str) -> Self {
        Self(keyring::Entry::new(service, account).ok())
    }
}

impl SecretSlot for KeychainSlot {
    fn read(&self) -> Result<Option<String>, String> {
        let Some(entry) = &self.0 else {
            return Ok(None);
        };
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, value: &str) -> Result<(), String> {
        match &self.0 {
            Some(entry) => entry.set_password(value).map_err(|error| error.to_string()),
            None => Err("the keychain entry could not be opened".to_owned()),
        }
    }

    fn remove(&self) -> Result<(), String> {
        match &self.0 {
            Some(entry) => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(error.to_string()),
            },
            None => Ok(()),
        }
    }
}

/// Reads `account` from the keychain under `service`, carrying a secret 1.x
/// stored under the legacy service name over ([`carry_over`]).
pub fn keychain_get(service: &str, account: &str) -> Result<Option<String>, String> {
    let new = KeychainSlot::new(service, account);
    match legacy_keychain_service(service) {
        Some(legacy) => carry_over(&new, &KeychainSlot::new(legacy, account)),
        None => new.read(),
    }
}

/// Deletes `account` under `service` and under its 1.x service name, so a
/// secret that was never carried over cannot come back after a delete.
pub fn keychain_delete(service: &str, account: &str) -> Result<(), String> {
    if let Some(legacy) = legacy_keychain_service(service) {
        let _ = KeychainSlot::new(legacy, account).remove();
    }
    KeychainSlot::new(service, account).remove()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_legacy_data_dir_moves_once_and_keeps_its_files() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        std::fs::create_dir_all(legacy.join("threads")).unwrap();
        std::fs::write(legacy.join("access_token"), "token").unwrap();
        assert_eq!(peek_default_data_dir(base.path()), legacy);

        let resolved = resolve_default_data_dir(base.path());
        assert_eq!(resolved, base.path().join("rein"));
        assert_eq!(
            std::fs::read_to_string(resolved.join("access_token")).unwrap(),
            "token"
        );
        assert!(resolved.join("threads").is_dir());
        // Only the link a rolled-back 1.x daemon needs is left at the old path.
        assert!(is_rollback_link(&legacy, &resolved));
        // A second start finds nothing left to move.
        assert_eq!(resolve_default_data_dir(base.path()), resolved);
        assert_eq!(peek_default_data_dir(base.path()), resolved);
    }

    #[test]
    fn an_empty_new_dir_gives_way_to_1x_data() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(legacy.join("access_token"), "old").unwrap();
        assert_eq!(peek_default_data_dir(base.path()), legacy);
        assert_eq!(resolve_default_data_dir(base.path()), new);
        assert_eq!(
            std::fs::read_to_string(new.join("access_token")).unwrap(),
            "old"
        );
        // Both empty: nothing to carry over, the rein folder stays.
        let other = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(other.path().join("h4rn")).unwrap();
        std::fs::create_dir_all(other.path().join("rein")).unwrap();
        assert_eq!(
            peek_default_data_dir(other.path()),
            other.path().join("rein")
        );
        assert_eq!(
            resolve_default_data_dir(other.path()),
            other.path().join("rein")
        );
        assert!(other.path().join("h4rn").is_dir());
    }

    /// For every mix of a missing, empty or populated 1.x and rein folder,
    /// the peek names where the data that resolving then uses is now: the
    /// rein folder it settles on, or the 1.x folder it moves there.
    #[test]
    fn peek_agrees_with_resolve() {
        #[derive(Clone, Copy, Debug)]
        enum State {
            Missing,
            Empty,
            Data,
        }
        let states = [State::Missing, State::Empty, State::Data];
        let make = |dir: &Path, state: State, marker: &str| match state {
            State::Missing => {}
            State::Empty => std::fs::create_dir_all(dir).unwrap(),
            State::Data => {
                std::fs::create_dir_all(dir).unwrap();
                std::fs::write(dir.join(marker), marker).unwrap();
            }
        };
        let contents = |dir: &Path| -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(dir)
                .map(|entries| {
                    entries
                        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                        // The move takes the daemon lock, which leaves its file.
                        .filter(|name| !name.ends_with(".lock"))
                        .collect()
                })
                .unwrap_or_default();
            names.sort();
            names
        };
        for old in states {
            for current in states {
                let base = tempfile::tempdir().unwrap();
                let legacy = base.path().join("h4rn");
                let new = base.path().join("rein");
                make(&legacy, old, "from-h4rn");
                make(&new, current, "from-rein");
                let peeked = peek_default_data_dir(base.path());
                let before = contents(&peeked);
                let resolved = resolve_default_data_dir(base.path());
                let case = format!("h4rn {old:?}, rein {current:?}");
                if peeked == new {
                    assert_eq!(resolved, new, "{case}");
                } else {
                    assert_eq!(peeked, legacy, "{case}");
                    assert!(
                        resolved == legacy || is_rollback_link(&legacy, &new),
                        "{case}: the peeked 1.x folder was neither kept nor moved"
                    );
                }
                assert_eq!(contents(&resolved), before, "{case}");
            }
        }
    }

    #[test]
    fn an_existing_new_dir_is_never_clobbered() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(legacy.join("access_token"), "old").unwrap();
        std::fs::write(new.join("access_token"), "new").unwrap();
        assert_eq!(migrate_data_dir(&legacy, &new), DirMigration::BothExist);
        assert_eq!(resolve_default_data_dir(base.path()), new);
        assert_eq!(
            std::fs::read_to_string(new.join("access_token")).unwrap(),
            "new"
        );
        assert_eq!(
            std::fs::read_to_string(legacy.join("access_token")).unwrap(),
            "old"
        );
    }

    #[test]
    fn a_fresh_machine_gets_the_new_dir() {
        let base = tempfile::tempdir().unwrap();
        assert_eq!(
            resolve_default_data_dir(base.path()),
            base.path().join("rein")
        );
        assert!(
            !base.path().join("rein").exists(),
            "nothing is created here"
        );
    }

    #[test]
    fn a_dir_a_running_daemon_holds_is_used_where_it_is() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        std::fs::create_dir_all(&legacy).unwrap();
        let held = crate::daemon::DataDirLock::acquire(&legacy).unwrap();
        assert!(legacy.join(LEGACY_DAEMON_LOCK_FILE).exists());
        assert!(matches!(
            migrate_data_dir(&legacy, &base.path().join("rein")),
            DirMigration::KeptLegacy(_)
        ));
        assert_eq!(resolve_default_data_dir(base.path()), legacy);
        drop(held);
        assert_eq!(
            resolve_default_data_dir(base.path()),
            base.path().join("rein")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_moved_dir_leaves_a_link_a_rolled_back_1x_daemon_can_use() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        std::fs::create_dir_all(legacy.join("worktrees")).unwrap();
        std::fs::write(legacy.join("access_token"), "token").unwrap();

        assert_eq!(resolve_default_data_dir(base.path()), new);
        assert!(new.is_dir() && !new.is_symlink());
        assert!(legacy.is_symlink());
        assert!(is_rollback_link(&legacy, &new));
        // A 1.x daemon still started on `<data>/h4rn` reads and writes the
        // same files, and its lock excludes a 2.x daemon on the rein folder.
        assert_eq!(
            std::fs::read_to_string(legacy.join("access_token")).unwrap(),
            "token"
        );
        std::fs::write(legacy.join("written-by-1x"), "x").unwrap();
        assert!(new.join("written-by-1x").is_file());
        let held = crate::daemon::DataDirLock::acquire(&legacy).unwrap();
        assert!(crate::daemon::DataDirLock::acquire(&new).is_err());
        drop(held);

        // The link is never a second data directory or something to move.
        assert_eq!(migrate_data_dir(&legacy, &new), DirMigration::Nothing);
        assert_eq!(resolve_default_data_dir(base.path()), new);
        assert_eq!(peek_default_data_dir(base.path()), new);
        assert!(legacy.is_symlink());
        assert!(new.join("access_token").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_rollback_link_is_not_moved() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        // The rein folder was removed by hand; its link stays behind.
        std::os::unix::fs::symlink(&new, &legacy).unwrap();
        assert!(is_rollback_link(&legacy, &new));
        assert_eq!(peek_default_data_dir(base.path()), new);
        assert_eq!(migrate_data_dir(&legacy, &new), DirMigration::Nothing);
        assert!(legacy.is_symlink(), "the link itself is left alone");
        assert!(!new.exists(), "nothing is moved through the link");
    }

    #[test]
    fn a_move_whose_rollback_link_fails_is_undone() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("access_token"), "token").unwrap();

        let refuse = |_: &Path, _: &Path| -> std::io::Result<()> {
            Err(std::io::Error::other("a junction needs a local path"))
        };
        let outcome = migrate_data_dir_with(&legacy, &new, &refuse);
        assert!(
            matches!(&outcome, DirMigration::KeptLegacy(reason) if reason.contains("not moved")),
            "{outcome:?}"
        );
        // The data is back where 1.x looks, and nothing is at the new name.
        assert_eq!(
            std::fs::read_to_string(legacy.join("access_token")).unwrap(),
            "token"
        );
        assert!(std::fs::symlink_metadata(&new).is_err());
        // The daemon then runs on the 1.x folder, and tries again next start.
        assert_eq!(resolve_moved_dir_with(&legacy, &new, &refuse), legacy);
        assert_eq!(resolve_moved_dir_with(&legacy, &new, &link_moved_dir), new);
        assert!(is_rollback_link(&legacy, &new));
    }

    #[cfg(unix)]
    #[test]
    fn a_1x_folder_that_was_itself_a_symlink_still_moves() {
        // Someone kept h4rn's data on another disk behind a symlink.
        let base = tempfile::tempdir().unwrap();
        let elsewhere = base.path().join("disk").join("h4rn-data");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("access_token"), "token").unwrap();
        let legacy = base.path().join("h4rn");
        let new = base.path().join("rein");
        std::os::unix::fs::symlink(&elsewhere, &legacy).unwrap();
        assert!(!is_rollback_link(&legacy, &new));

        assert_eq!(migrate_data_dir(&legacy, &new), DirMigration::Moved);
        assert_eq!(std::fs::read_link(&new).unwrap(), elsewhere);
        assert!(is_rollback_link(&legacy, &new));
        assert_eq!(
            std::fs::read_to_string(legacy.join("access_token")).unwrap(),
            "token"
        );
    }

    #[test]
    fn only_the_1x_default_folder_counts_as_the_default() {
        let base = Path::new("/home/me/.local/share");
        assert!(is_legacy_default_data_dir(&base.join("h4rn"), base));
        assert!(!is_legacy_default_data_dir(Path::new("/srv/h4rn"), base));
        assert!(!is_legacy_default_data_dir(&base.join("rein"), base));
    }

    #[test]
    fn every_keychain_service_maps_to_its_1x_name() {
        for (new, legacy) in LEGACY_KEYCHAIN_SERVICES {
            assert_eq!(legacy_keychain_service(new), Some(legacy));
            assert_eq!(new.replace("rein", "h4rn"), legacy);
        }
        assert_eq!(legacy_keychain_service("other"), None);
    }
}
