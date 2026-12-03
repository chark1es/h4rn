//! Carries an h4rn 1.x desktop install over to rein (ADR-066).
//!
//! h4rn 1.x was `dev.h4rn.desktop`; rein is `dev.rein.desktop`. Tauri keys
//! every app folder by that identifier, and so does the WebView's storage
//! (localStorage, IndexedDB, cookies), which holds the paired hosts and the
//! view's settings. [`migrate_app_dirs`] moves each 1.x folder to the rein
//! name before Tauri builds the app, so before any plugin reads a file and
//! before any webview exists:
//!
//! - config, data, local data, cache and log folders (`<base>/<identifier>`);
//!   on Windows and Linux the WebView's data lives in the local data folder
//!   (`EBWebView` for WebView2, the WebKitGTK context dirs);
//! - on macOS, WKWebView keeps its data outside the app's folders, in
//!   `~/Library/WebKit/<identifier>` and `~/Library/HTTPStorages/<identifier>`.
//!
//! Nothing is deleted. A rein folder that already has content is never
//! overwritten; the 1.x one is then left alone. A move that fails is retried
//! briefly (the 1.x app may still be exiting after it ran the installer), then
//! falls back to a copy that leaves the 1.x folder in place.

use std::path::{Path, PathBuf};

/// The identifier h4rn 1.x was installed under.
pub const LEGACY_IDENTIFIER: &str = "dev.h4rn.desktop";

/// The product name h4rn 1.x registered its login item under.
pub const LEGACY_PRODUCT_NAME: &str = "h4rn";

/// The daemon's 1.x name. A daemon installed by hand on `PATH` (or inside a
/// WSL distribution) keeps it after `h4rnd update` installs 2.x, so the
/// shell falls back to it after `reind`.
pub const LEGACY_DAEMON_BINARY: &str = "h4rnd";

/// What happened to one folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// There was no 1.x folder.
    Nothing,
    /// The 1.x folder was renamed to the rein one.
    Moved,
    /// The 1.x folder was copied; it is left in place.
    Copied,
    /// Both had content; the rein one is used and the 1.x one left alone.
    BothExist,
    /// Neither a move nor a copy worked; the reason is logged.
    Failed(String),
}

/// One folder pair: the 1.x path and the rein path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub legacy: PathBuf,
    pub current: PathBuf,
}

/// Every folder the app and its WebView keep under `identifier`, paired with
/// the same folder under the 1.x identifier. Mirrors Tauri's `PathResolver`
/// (`app_config_dir`, `app_data_dir`, `app_local_data_dir`, `app_cache_dir`,
/// `app_log_dir`), which resolves these through the same `dirs` calls.
pub fn app_dir_pairs(identifier: &str) -> Vec<Pair> {
    let mut bases: Vec<PathBuf> = [
        dirs::config_dir(),
        dirs::data_dir(),
        dirs::data_local_dir(),
        dirs::cache_dir(),
    ]
    .into_iter()
    .flatten()
    .collect();
    if cfg!(target_os = "macos")
        && let Some(home) = dirs::home_dir()
    {
        let library = home.join("Library");
        bases.push(library.join("Logs"));
        bases.push(library.join("WebKit"));
        bases.push(library.join("HTTPStorages"));
    }
    pairs_under(&bases, identifier)
}

/// The `<base>/<identifier>` pairs for each distinct base, in order.
pub fn pairs_under(bases: &[PathBuf], identifier: &str) -> Vec<Pair> {
    let mut pairs: Vec<Pair> = Vec::new();
    for base in bases {
        let pair = Pair {
            legacy: base.join(LEGACY_IDENTIFIER),
            current: base.join(identifier),
        };
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    pairs
}

/// Moves every 1.x folder over and returns a log line for each one that was
/// there, for diagnostics once they are set up.
pub fn migrate_app_dirs(identifier: &str) -> Vec<String> {
    if identifier == LEGACY_IDENTIFIER {
        return Vec::new();
    }
    let mut notes = Vec::new();
    for pair in app_dir_pairs(identifier) {
        let outcome = migrate(&pair, &std::thread::sleep);
        let note = match &outcome {
            Outcome::Nothing => continue,
            Outcome::Moved => "moved",
            Outcome::Copied => "copied (the h4rn folder was left in place)",
            Outcome::BothExist => "left alone: the rein folder already has content",
            Outcome::Failed(reason) => {
                notes.push(format!(
                    "could not carry over {}: {reason}",
                    pair.legacy.display()
                ));
                continue;
            }
        };
        notes.push(format!(
            "h4rn folder {} -> {}: {note}",
            pair.legacy.display(),
            pair.current.display()
        ));
    }
    notes
}

/// Carries one folder over. `sleep` is injected so tests do not wait.
pub fn migrate(pair: &Pair, sleep: &dyn Fn(std::time::Duration)) -> Outcome {
    if !pair.legacy.is_dir() {
        return Outcome::Nothing;
    }
    if pair.current.exists() {
        // Something may have created an empty rein folder already; an empty
        // one holds nothing to keep.
        if !is_empty_dir(&pair.current) || std::fs::remove_dir(&pair.current).is_err() {
            return Outcome::BothExist;
        }
    }
    if let Some(parent) = pair.current.parent()
        && let Err(error) = std::fs::create_dir_all(parent)
    {
        return Outcome::Failed(format!("create {}: {error}", parent.display()));
    }
    let mut last = None;
    for attempt in 0..5 {
        if attempt > 0 {
            sleep(std::time::Duration::from_millis(300));
        }
        match std::fs::rename(&pair.legacy, &pair.current) {
            Ok(()) => return Outcome::Moved,
            Err(error) => last = Some(error),
        }
    }
    match copy_tree(&pair.legacy, &pair.current) {
        Ok(()) => Outcome::Copied,
        Err(error) => {
            // A half copy must not shadow the 1.x folder on the next start.
            let _ = std::fs::remove_dir_all(&pair.current);
            Outcome::Failed(format!(
                "move failed ({}), copy failed ({error})",
                last.map(|error| error.to_string()).unwrap_or_default()
            ))
        }
    }
}

fn is_empty_dir(path: &Path) -> bool {
    std::fs::read_dir(path)
        .map(|mut entries| entries.next().is_none())
        .unwrap_or(false)
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
        // Symlinks and sockets (a running WebKit's) are not carried.
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Start at login
// ---------------------------------------------------------------------------

/// Where h4rn 1.x's login item lives, when it is a file (macOS, Linux).
#[cfg(not(windows))]
pub fn legacy_login_item_file(home: &Path) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        Some(
            home.join("Library")
                .join("LaunchAgents")
                .join(format!("{LEGACY_PRODUCT_NAME}.plist")),
        )
    } else if cfg!(target_os = "linux") {
        let config = dirs::config_dir().unwrap_or_else(|| home.join(".config"));
        Some(
            config
                .join("autostart")
                .join(format!("{LEGACY_PRODUCT_NAME}.desktop")),
        )
    } else {
        None
    }
}

/// The `Run` key h4rn 1.x's login item sits in on Windows.
#[cfg(windows)]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

/// Where rein's NSIS installer records h4rn's login item (Windows). h4rn's
/// uninstaller, which that installer runs, deletes the `Run` value before
/// rein first starts, so the installer copies it here (`windows/hooks.nsh`).
#[cfg(windows)]
const MIGRATION_KEY: &str = r"HKCU\Software\rein\Migration";

/// The value under [`MIGRATION_KEY`] that holds h4rn's former `Run` command.
#[cfg_attr(not(windows), allow(dead_code))]
const LOGIN_ITEM_MARKER: &str = "h4rnLoginItem";

/// Whether h4rn 1.x was set to start at login.
pub fn legacy_login_item_present() -> bool {
    #[cfg(windows)]
    {
        let run = reg_output(&["query", RUN_KEY, "/v", LEGACY_PRODUCT_NAME])
            .and_then(|output| reg_query_value(&output, LEGACY_PRODUCT_NAME));
        let marker = reg_output(&["query", MIGRATION_KEY, "/v", LOGIN_ITEM_MARKER])
            .and_then(|output| reg_query_value(&output, LOGIN_ITEM_MARKER));
        login_item_carries_over(run.as_deref(), marker.as_deref())
    }
    #[cfg(not(windows))]
    {
        dirs::home_dir()
            .and_then(|home| legacy_login_item_file(&home))
            .is_some_and(|file| file.exists())
    }
}

/// Whether h4rn's start-at-login carries over on Windows: its `Run` value is
/// still there (an MSI upgrade, or rein started before the uninstaller ran),
/// or the NSIS installer recorded it before h4rn's uninstaller deleted it.
#[cfg_attr(not(windows), allow(dead_code))]
fn login_item_carries_over(run_value: Option<&str>, installer_marker: Option<&str>) -> bool {
    [run_value, installer_marker]
        .into_iter()
        .flatten()
        .any(|command| !command.trim().is_empty())
}

/// The data of value `name` in `reg query <key> /v <name>` output.
///
/// The output lists it as `    <name>    REG_SZ    <data>`.
#[cfg_attr(not(windows), allow(dead_code))]
fn reg_query_value(output: &str, name: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let rest = line.trim_start().strip_prefix(name)?;
        if !rest.starts_with([' ', '\t']) {
            return None;
        }
        let mut fields = rest.trim_start().splitn(2, char::is_whitespace);
        let kind = fields.next()?;
        if !kind.starts_with("REG_") {
            return None;
        }
        Some(fields.next().unwrap_or_default().trim().to_owned())
    })
}

/// Removes h4rn 1.x's login item, which points at a binary that is gone, and
/// the installer's record of it.
pub fn remove_legacy_login_item() {
    #[cfg(windows)]
    {
        let _ = reg_output(&["delete", RUN_KEY, "/v", LEGACY_PRODUCT_NAME, "/f"]);
        let _ = reg_output(&["delete", MIGRATION_KEY, "/f"]);
    }
    #[cfg(not(windows))]
    if let Some(file) = dirs::home_dir().and_then(|home| legacy_login_item_file(&home)) {
        let _ = std::fs::remove_file(file);
    }
}

/// Runs `reg` and returns its output when it succeeded.
#[cfg(windows)]
fn reg_output(args: &[&str]) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("reg")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_sleep(_: std::time::Duration) {}

    fn pair(base: &Path) -> Pair {
        Pair {
            legacy: base.join(LEGACY_IDENTIFIER),
            current: base.join("dev.rein.desktop"),
        }
    }

    #[test]
    fn a_1x_folder_moves_with_its_webview_storage() {
        let base = tempfile::tempdir().unwrap();
        let pair = pair(base.path());
        let storage = pair.legacy.join("EBWebView").join("Default");
        std::fs::create_dir_all(&storage).unwrap();
        std::fs::write(storage.join("Local Storage"), "paired hosts").unwrap();
        std::fs::write(pair.legacy.join("shell-settings.json"), "{}").unwrap();

        assert_eq!(migrate(&pair, &no_sleep), Outcome::Moved);
        assert!(!pair.legacy.exists());
        assert_eq!(
            std::fs::read_to_string(
                pair.current
                    .join("EBWebView")
                    .join("Default")
                    .join("Local Storage")
            )
            .unwrap(),
            "paired hosts"
        );
        // A second start has nothing to do.
        assert_eq!(migrate(&pair, &no_sleep), Outcome::Nothing);
    }

    #[test]
    fn an_empty_rein_folder_does_not_block_the_move() {
        let base = tempfile::tempdir().unwrap();
        let pair = pair(base.path());
        std::fs::create_dir_all(&pair.legacy).unwrap();
        std::fs::write(pair.legacy.join("a"), "1").unwrap();
        std::fs::create_dir_all(&pair.current).unwrap();
        assert_eq!(migrate(&pair, &no_sleep), Outcome::Moved);
        assert_eq!(
            std::fs::read_to_string(pair.current.join("a")).unwrap(),
            "1"
        );
    }

    #[test]
    fn a_rein_folder_with_content_is_never_overwritten() {
        let base = tempfile::tempdir().unwrap();
        let pair = pair(base.path());
        std::fs::create_dir_all(&pair.legacy).unwrap();
        std::fs::create_dir_all(&pair.current).unwrap();
        std::fs::write(pair.legacy.join("a"), "old").unwrap();
        std::fs::write(pair.current.join("a"), "new").unwrap();
        assert_eq!(migrate(&pair, &no_sleep), Outcome::BothExist);
        assert_eq!(
            std::fs::read_to_string(pair.current.join("a")).unwrap(),
            "new"
        );
        assert_eq!(
            std::fs::read_to_string(pair.legacy.join("a")).unwrap(),
            "old"
        );
    }

    #[test]
    fn no_1x_folder_means_nothing_is_created() {
        let base = tempfile::tempdir().unwrap();
        let pair = pair(base.path());
        assert_eq!(migrate(&pair, &no_sleep), Outcome::Nothing);
        assert!(!pair.current.exists());
    }

    #[test]
    fn a_copy_keeps_the_tree_and_the_original() {
        let base = tempfile::tempdir().unwrap();
        let from = base.path().join("from");
        std::fs::create_dir_all(from.join("nested")).unwrap();
        std::fs::write(from.join("nested").join("f"), "x").unwrap();
        let to = base.path().join("to");
        copy_tree(&from, &to).unwrap();
        assert_eq!(
            std::fs::read_to_string(to.join("nested").join("f")).unwrap(),
            "x"
        );
        assert!(from.join("nested").join("f").exists());
    }

    #[test]
    fn shared_bases_are_paired_once() {
        let bases = vec![
            PathBuf::from("/home/me/.local/share"),
            PathBuf::from("/home/me/.local/share"),
            PathBuf::from("/home/me/.config"),
        ];
        let pairs = pairs_under(&bases, "dev.rein.desktop");
        assert_eq!(pairs.len(), 2);
        assert_eq!(
            pairs[0].legacy,
            PathBuf::from("/home/me/.local/share/dev.h4rn.desktop")
        );
        assert_eq!(
            pairs[0].current,
            PathBuf::from("/home/me/.local/share/dev.rein.desktop")
        );
    }

    #[test]
    fn the_rein_identifier_is_the_one_configured() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], "dev.rein.desktop");
        assert_ne!(config["identifier"], LEGACY_IDENTIFIER);
    }
    #[test]
    fn an_nsis_upgrade_keeps_start_at_login_when_h4rn_had_it_on() {
        // h4rn's uninstaller deleted its Run value; the installer recorded it.
        let marker = reg_query_value(
            "\r\nHKEY_CURRENT_USER\\Software\\rein\\Migration\r\n    h4rnLoginItem    REG_SZ    \"C:\\Users\\a\\AppData\\Local\\h4rn\\h4rn.exe\"\r\n\r\n",
            LOGIN_ITEM_MARKER,
        );
        assert_eq!(
            marker.as_deref(),
            Some("\"C:\\Users\\a\\AppData\\Local\\h4rn\\h4rn.exe\"")
        );
        assert!(login_item_carries_over(None, marker.as_deref()));
        // An MSI upgrade leaves h4rn's own Run value in place.
        let run = reg_query_value(
            "HKEY_CURRENT_USER\\...\\Run\n    h4rn\tREG_SZ\tC:\\h4rn\\h4rn.exe --minimized\n",
            LEGACY_PRODUCT_NAME,
        );
        assert_eq!(run.as_deref(), Some("C:\\h4rn\\h4rn.exe --minimized"));
        assert!(login_item_carries_over(run.as_deref(), None));
    }

    #[test]
    fn an_nsis_upgrade_leaves_start_at_login_off_when_h4rn_had_it_off() {
        // `reg query` fails for a missing value, so neither source is read.
        assert!(!login_item_carries_over(None, None));
        assert!(!login_item_carries_over(Some(""), Some("  ")));
        // Another value whose name merely starts with h4rn is not h4rn's.
        assert_eq!(
            reg_query_value(
                "    h4rnd    REG_SZ    C:\\x\\h4rnd.exe\n",
                LEGACY_PRODUCT_NAME
            ),
            None
        );
        assert_eq!(reg_query_value("", LOGIN_ITEM_MARKER), None);
    }
}
