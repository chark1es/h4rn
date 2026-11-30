//! The tray icon and the window's close behaviour.
//!
//! With "Keep running in tray" on, the close button hides the window and the
//! daemon (and every running turn) stays alive. With it off, closing the window
//! quits the app as before. The tray menu always offers Open h4rn and Quit.
//! If this icon could not be created, closing always quits: hiding the only
//! window would leave no way back.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WindowEvent};

use crate::lifecycle::{CloseAction, Quitting};
use crate::settings::{self, ShellSettingsState, TrayAvailability};

/// What a dock click or second launch asks the shell to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum Reveal {
    /// Show the main window, restore it and focus it.
    ShowAndFocus,
}

/// The action for a reopen request.
///
/// macOS can report a visible window that is merely behind another app, and a
/// tray-only app has no other way back, so both answers reveal the window.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn reopen_action(_has_visible_windows: bool) -> Reveal {
    Reveal::ShowAndFocus
}

/// Brings the main window back from the tray: Open h4rn, a tray click, a
/// second launch, a dock click.
///
/// Not while a quit is stopping the daemon: the quit hid the window, and
/// showing it again would only have it vanish when the stop ends.
pub fn show_main(app: &AppHandle) {
    if app.state::<Quitting>().is_quitting() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Brings the window and tray icon back after an update install that failed.
///
/// On Windows the updater plugin hides every window and drops the tray icon
/// just before it starts the installer; if the installer then fails to start,
/// the app keeps running and needs both again.
pub fn restore(app: &AppHandle) {
    if app.tray_by_id(TRAY_ID).is_none() {
        if let Err(error) = create(app) {
            crate::diagnostics::warn(&format!("could not restore the tray icon: {error}"));
        }
    }
    show_main(app);
}

const TRAY_ID: &str = "h4rn";

/// Adds the Open h4rn / Quit tray icon.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open h4rn", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("h4rn")
        .menu(&menu)
        // A left click is "show me the app"; the menu is on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Makes the close button respect the persisted tray choice.
pub fn watch_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let handle = app.clone();
    let target = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let keep_in_tray = settings::keep_in_tray(
                &handle.state::<ShellSettingsState>(),
                &handle.state::<TrayAvailability>(),
            );
            // A quit closes the window for real: hiding it to the tray would
            // keep this process alive. During an update handoff the window
            // is hidden instead and the quit waits for the installer, so the
            // app cannot exit between stopping the daemon and installing.
            match handle.state::<Quitting>().on_close_requested(keep_in_tray) {
                CloseAction::Close => {}
                CloseAction::HideToTray | CloseAction::HideUntilHandoffEnds => {
                    api.prevent_close();
                    let _ = target.hide();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reopen_always_shows_and_focuses_the_window() {
        // macOS can send Reopen with `has_visible_windows: true` when the
        // window is behind other apps; both cases must reveal it, because a
        // tray-only app has no other way back.
        assert_eq!(reopen_action(false), Reveal::ShowAndFocus);
        assert_eq!(reopen_action(true), Reveal::ShowAndFocus);
    }
}
