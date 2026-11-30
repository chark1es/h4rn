//! Desktop app updates (ADR-043), following t3code's desktop updater.
//!
//! - The shell checks 15 s after launch and then every four hours while the
//!   auto-check toggle is on. A check that cannot run is logged; a failed
//!   background check keeps an update that is already downloaded.
//! - When a check finds a newer release, the shell downloads and verifies it
//!   in the background and keeps the bytes in memory. Nothing installs on its
//!   own: the view offers "Restart to update" and the person chooses when.
//! - Installing re-checks first (a release published since the download
//!   replaces it), records `{fromVersion, targetVersion}`, stops the local
//!   daemon and waits for it (`DaemonState::stop_for_update`), then hands the
//!   bytes to the installer and relaunches. On the next launch a record whose
//!   `fromVersion` is still the running version means the update did not
//!   apply, and the view says so.
//! - If the install fails, the daemon is started again, the quitting flag is
//!   cleared and the error is reported; the app keeps working.
//!
//! Check, download and install are single-flight. The view only renders: it
//! calls the `app_update_*` commands and listens for one `h4rn://update-state`
//! event that carries the whole [`UpdateStatus`].

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::daemon::{self, DaemonState};
use crate::diagnostics;
use crate::lifecycle::Quitting;
use crate::shutdown::UpdateStopError;
use crate::tray;
use crate::update_machine::{self as machine, InstallRecord, Status, UpdateStatus};

/// Wait this long after launch so the window and daemon get the first seconds.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(15);

/// Time between automatic checks.
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);

/// A check that has not answered by now counts as failed, so the re-check
/// before an install can never hold up the restart for long.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

/// The one event the view listens to.
pub const EVENT_STATE: &str = "h4rn://update-state";

/// Logged reasons; the view words each failure itself, by `errorContext`.
const CHECK_FAILED: &str = "The update server could not be reached.";
const DOWNLOAD_FAILED: &str = "The update did not download.";
const INSTALL_FAILED: &str = "The update could not be installed.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Check,
    Download,
    Install,
}

/// Shell-owned updater state.
pub struct UpdateState {
    inner: Mutex<Inner>,
}

struct Inner {
    status: UpdateStatus,
    /// The release the endpoint offered in the last successful check.
    pending: Option<Update>,
    /// A verified download, ready for the installer.
    download: Option<Downloaded>,
    /// The action in flight, if any.
    action: Option<Action>,
}

struct Downloaded {
    version: String,
    update: Update,
    bytes: Vec<u8>,
}

impl UpdateState {
    /// Builds the initial state: disabled when this build cannot update
    /// itself, and with the version of an update that did not apply.
    pub fn new(app: &AppHandle) -> Self {
        let current = app.package_info().version.to_string();
        let enabled = updater_enabled(app);
        let mut status = machine::initial(current.clone(), enabled, true);
        if let Some(path) = install_record_path(app) {
            status.not_applied_version = machine::read_not_applied(&path, &current);
        }
        if let Some(version) = &status.not_applied_version {
            diagnostics::warn(&format!(
                "the update to {version} did not apply; still running {current}"
            ));
        }
        if !enabled {
            diagnostics::info("updates are off: this build has no updater endpoint or key");
        }
        Self {
            inner: Mutex::new(Inner {
                status,
                pending: None,
                download: None,
                action: None,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn snapshot(&self) -> UpdateStatus {
        self.lock().status.clone()
    }
}

/// Whether this build can update itself: the updater plugin is configured and
/// the signing key is a real one, not the development placeholder.
fn updater_enabled(app: &AppHandle) -> bool {
    let key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|key| key.as_str())
        .unwrap_or_default()
        .trim();
    !key.is_empty() && !key.starts_with("__") && app.updater().is_ok()
}

fn install_record_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|directory| directory.join(machine::INSTALL_RECORD_FILE))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn emit(app: &AppHandle, status: &UpdateStatus) {
    let _ = app.emit(EVENT_STATE, status);
}

/// Applies a reducer and announces the result.
fn update_status(
    app: &AppHandle,
    reduce: impl FnOnce(&UpdateStatus) -> UpdateStatus,
) -> UpdateStatus {
    let status = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        inner.status = reduce(&inner.status);
        inner.status.clone()
    };
    emit(app, &status);
    status
}

fn quitting(app: &AppHandle) -> bool {
    app.state::<Quitting>().is_set()
}

/// Whether `candidate` is a newer version than `current`.
fn is_newer(candidate: &str, current: &str) -> bool {
    match (
        semver::Version::parse(candidate),
        semver::Version::parse(current),
    ) {
        (Ok(candidate), Ok(current)) => candidate > current,
        _ => candidate != current,
    }
}

async fn check_endpoint(app: &AppHandle) -> Result<Option<Update>, String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    match tokio::time::timeout(CHECK_TIMEOUT, updater.check()).await {
        Ok(result) => result.map_err(|error| error.to_string()),
        Err(_) => Err("the check timed out".to_owned()),
    }
}

/// One check. With `auto_download`, a newer release starts downloading in
/// the background. A check while another action runs changes nothing.
async fn run_check(app: &AppHandle, auto_download: bool) -> UpdateStatus {
    {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        if !inner.status.enabled || inner.action.is_some() || quitting(app) {
            return inner.status.clone();
        }
        inner.action = Some(Action::Check);
    }
    update_status(app, |status| machine::on_check_start(status, now_ms()));

    let outcome = check_endpoint(app).await;
    let checked_at = now_ms();
    let status = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        inner.status = match outcome {
            Ok(Some(update)) => {
                let next = machine::on_update_available(
                    &inner.status,
                    &update.version,
                    update.body.clone(),
                    checked_at,
                );
                inner.pending = Some(update);
                next
            }
            Ok(None) => {
                inner.pending = None;
                machine::on_no_update(&inner.status, checked_at)
            }
            Err(error) => {
                diagnostics::info(&format!("update check did not complete: {error}"));
                machine::on_check_failure(&inner.status, CHECK_FAILED, checked_at)
            }
        };
        inner.action = None;
        inner.status.clone()
    };
    emit(app, &status);

    if auto_download && machine::can_download(&status) {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            run_download(&handle).await;
        });
    }
    status
}

/// Downloads and verifies the offered release, keeping the bytes in memory.
async fn run_download(app: &AppHandle) -> UpdateStatus {
    let update = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        let ready = machine::can_download(&inner.status) && inner.action.is_none();
        let update = inner.pending.clone().filter(|update| {
            inner.status.available_version.as_deref() == Some(update.version.as_str())
        });
        match update {
            Some(update) if ready && !quitting(app) => {
                inner.action = Some(Action::Download);
                update
            }
            _ => return inner.status.clone(),
        }
    };
    update_status(app, machine::on_download_start);
    diagnostics::info(&format!("downloading h4rn {}", update.version));

    let mut received = 0_u64;
    let mut last_percent = Some(0);
    let result = update
        .download(
            |chunk, total| {
                received = received.saturating_add(chunk as u64);
                let percent = machine::percent(received, total);
                if percent != last_percent {
                    last_percent = percent;
                    update_status(app, |status| machine::on_download_progress(status, percent));
                }
            },
            || {},
        )
        .await;

    let status = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        inner.status = match result {
            Ok(bytes) => {
                diagnostics::info(&format!("downloaded h4rn {}", update.version));
                let next = machine::on_download_complete(&inner.status, &update.version);
                inner.download = Some(Downloaded {
                    version: update.version.clone(),
                    update,
                    bytes,
                });
                next
            }
            Err(error) => {
                diagnostics::warn(&format!("update download failed: {error}"));
                machine::on_download_failure(&inner.status, DOWNLOAD_FAILED)
            }
        };
        inner.action = None;
        inner.status.clone()
    };
    emit(app, &status);
    status
}

/// Stops the daemon, installs the downloaded bytes and relaunches.
async fn install_downloaded(app: &AppHandle) -> UpdateStatus {
    let downloaded = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        let matches = inner.download.as_ref().is_some_and(|download| {
            inner.status.downloaded_version.as_deref() == Some(download.version.as_str())
        });
        if !machine::can_install(&inner.status) || inner.action.is_some() || !matches {
            return inner.status.clone();
        }
        // Start the handoff before anything is stopped: the tray stops
        // hiding the window, a quit is deferred until the installer has
        // started, background checks and new installs stand down, and nothing
        // starts the daemon again behind this install. A quit already under
        // way wins: nothing has been stopped or written yet.
        if !app.state::<Quitting>().begin_handoff() {
            return inner.status.clone();
        }
        let Some(download) = inner.download.take() else {
            app.state::<Quitting>().handoff_failed();
            return inner.status.clone();
        };
        inner.action = Some(Action::Install);
        download
    };

    diagnostics::info(&format!(
        "stopping h4rnd before installing h4rn {}",
        downloaded.version
    ));
    let stopper = app.clone();
    let deadline = std::time::Instant::now() + crate::shutdown::UPDATE_STOP_BUDGET;
    let stopped = tauri::async_runtime::spawn_blocking(move || {
        stopper.state::<DaemonState>().stop_for_update(deadline)
    })
    .await
    .unwrap_or_else(|error| {
        Err(UpdateStopError::Unverified(format!(
            "the stop did not finish: {error}"
        )))
    });
    // The installer runs only on a verified exit. Otherwise it would fail to
    // replace a running h4rnd.exe on Windows, or relaunch onto the old
    // daemon; keep the download and let the person try again.
    if let Err(error) = stopped {
        diagnostics::warn(&format!(
            "not installing h4rn {}: {error}",
            downloaded.version
        ));
        return recover_failed_install(app, None, downloaded).await;
    }

    // Written as late as possible, right before the installer: an app that
    // exits before this point leaves no record, so the next launch cannot
    // report a false "did not apply".
    let record_path = install_record_path(app);
    if let Some(path) = &record_path {
        let record = InstallRecord {
            from_version: app.package_info().version.to_string(),
            target_version: downloaded.version.clone(),
        };
        if let Err(error) = machine::write_install_record(path, &record) {
            diagnostics::warn(&format!("could not record the update install: {error}"));
        }
    }

    diagnostics::info(&format!("installing h4rn {}", downloaded.version));
    // Windows: the plugin starts the installer and exits this process inside
    // `install`, skipping `RunEvent::Exit`; that is why the daemon was
    // stopped above. Elsewhere the new bundle is in place when this returns.
    match downloaded.update.install(&downloaded.bytes) {
        Ok(()) => {
            diagnostics::info("update installed; relaunching");
            // Goes through `RunEvent::Exit`: the handoff is set, the sidecar
            // is already stopped, and the single-instance lock is released
            // before the new process starts. Tauri ignores `prevent_exit` for
            // a restart, and `lib.rs` defers only other exit requests.
            app.restart()
        }
        Err(error) => {
            diagnostics::warn(&format!("update install failed: {error}"));
            recover_failed_install(app, record_path, downloaded).await
        }
    }
}

/// Puts the app back the way it was after an install that failed.
async fn recover_failed_install(
    app: &AppHandle,
    record_path: Option<PathBuf>,
    downloaded: Downloaded,
) -> UpdateStatus {
    if let Some(path) = &record_path {
        machine::remove_install_record(path);
    }
    // A quit asked for during the handoff was deferred; carry it out now
    // instead of bringing the app back.
    let exit_now = app.state::<Quitting>().handoff_failed();
    if !exit_now {
        // On Windows the plugin's before-exit hook already hid the window and
        // removed the tray icon before the installer failed to start.
        tray::restore(app);
        if !daemon::restart_after_failed_install(app).await {
            diagnostics::warn("h4rnd did not come back after the failed update install");
        }
    }
    let status = {
        let state = app.state::<UpdateState>();
        let mut inner = state.lock();
        inner.download = Some(downloaded);
        inner.status = machine::on_install_failure(&inner.status, INSTALL_FAILED);
        inner.action = None;
        inner.status.clone()
    };
    emit(app, &status);
    if exit_now {
        diagnostics::info("quitting as asked during the update handoff");
        app.exit(0);
    }
    status
}

/// Waits, bounded, for a check in flight to finish.
async fn wait_for_check(app: &AppHandle) {
    let deadline = tokio::time::Instant::now() + CHECK_TIMEOUT;
    while app.state::<UpdateState>().lock().action == Some(Action::Check)
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Checks on launch and then every four hours while the toggle is on.
pub fn spawn_background_checks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            let auto_check = app.state::<UpdateState>().snapshot().auto_check;
            if auto_check && !quitting(&app) {
                run_check(&app, true).await;
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// The current update state without contacting the server.
#[tauri::command]
pub fn app_update_state(state: State<'_, UpdateState>) -> UpdateStatus {
    state.snapshot()
}

/// Checks now; a newer release starts downloading in the background. A
/// check while a download or install runs is a no-op.
#[tauri::command]
pub async fn app_update_check(app: AppHandle) -> UpdateStatus {
    run_check(&app, true).await
}

/// Retries a download that failed.
#[tauri::command]
pub async fn app_update_download(app: AppHandle) -> UpdateStatus {
    run_download(&app).await
}

/// Turns the background check on or off.
#[tauri::command]
pub fn app_update_set_auto(app: AppHandle, enabled: bool) -> UpdateStatus {
    update_status(&app, |status| machine::with_auto_check(status, enabled))
}

/// Restarts into the downloaded update.
///
/// Re-checks first, as t3code's `installWithExpectedVersion` does: when a
/// newer release appeared since the download, that one is downloaded and
/// installed instead. `expected_version`, when given, must match the
/// download the person was shown. Returns only when the install did not
/// happen; the state then says why.
#[tauri::command]
pub async fn app_update_install(app: AppHandle, expected_version: Option<String>) -> UpdateStatus {
    // A background check may be running; let it land first, as t3code does.
    wait_for_check(&app).await;
    let retained = app.state::<UpdateState>().snapshot();
    let expected_matches = expected_version.is_none()
        || retained.downloaded_version.as_deref() == expected_version.as_deref();
    if quitting(&app) || !machine::can_install(&retained) || !expected_matches {
        return retained;
    }
    let Some(downloaded_version) = retained.downloaded_version.clone() else {
        return retained;
    };

    let checked = run_check(&app, false).await;
    if checked.status == Status::Available {
        let newer = checked
            .available_version
            .as_deref()
            .is_some_and(|version| is_newer(version, &downloaded_version));
        if newer {
            let downloaded = run_download(&app).await;
            if downloaded.status != Status::Downloaded {
                return downloaded;
            }
        } else {
            // A stale feed: keep the download the person was shown.
            update_status(&app, |status| UpdateStatus {
                checked_at: status.checked_at,
                ..retained.clone()
            });
        }
    }

    install_downloaded(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_compares_semantic_versions() {
        assert!(is_newer("1.10.0", "1.9.0"));
        assert!(!is_newer("1.9.0", "1.10.0"));
        assert!(!is_newer("1.3.0", "1.3.0"));
        assert!(is_newer("1.3.0", "1.3.0-beta.1"));
    }
}
