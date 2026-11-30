//! Whether the shell is on its way out, and how a quit and an update install
//! share that.
//!
//! An update install stops the daemon, hands the bundle to the installer and
//! relaunches. While that runs nothing may undo it: the close button must not
//! hide the window to the tray, background update checks must not start, a
//! second install must not begin, and a page asking for daemon endpoints must
//! not start the sidecar again. Every one of those reads this state.
//!
//! A quit the person asks for during that handoff (closing the window, tray
//! Quit, Cmd-Q) is deferred rather than allowed: the shell would otherwise
//! exit between the daemon stop and the installer, and the update would never
//! start. The updater's own relaunch goes ahead; if the install fails, the
//! deferred quit is carried out instead of bringing the app back.

use std::sync::atomic::{AtomicU8, Ordering};

const RUNNING: u8 = 0;
/// A real quit is under way.
const QUITTING: u8 = 1;
/// An update install is stopping the daemon and starting the installer.
const HANDOFF: u8 = 2;
/// As [`HANDOFF`], and the person asked to quit meanwhile.
const HANDOFF_EXIT: u8 = 3;

/// The shell's quit and install state.
#[derive(Default)]
pub struct Quitting(AtomicU8);

/// What to do with a quit request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitRequest {
    /// Let the app exit.
    Proceed,
    /// Keep running until the install handoff ends; the quit is remembered.
    Defer,
}

/// What the window's close button does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseAction {
    /// Close it for real.
    Close,
    /// Hide it to the tray and keep running.
    HideToTray,
    /// An install is handing off: hide it and quit once the handoff ends.
    HideUntilHandoffEnds,
}

impl Quitting {
    fn transition(&self, step: impl Fn(u8) -> u8) -> (u8, u8) {
        let mut current = self.0.load(Ordering::SeqCst);
        loop {
            let next = step(current);
            match self
                .0
                .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return (current, next),
                Err(actual) => current = actual,
            }
        }
    }

    /// A quit the person or the OS asked for. Deferred while an install is
    /// handing off; otherwise the shell is marked as quitting.
    pub fn request_exit(&self) -> ExitRequest {
        let (_, next) = self.transition(|state| match state {
            RUNNING | QUITTING => QUITTING,
            _ => HANDOFF_EXIT,
        });
        if next == HANDOFF_EXIT {
            ExitRequest::Defer
        } else {
            ExitRequest::Proceed
        }
    }

    /// Starts an install's handoff. Returns `false` when the shell is already
    /// quitting or another install is handing off.
    pub fn begin_handoff(&self) -> bool {
        self.0
            .compare_exchange(RUNNING, HANDOFF, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Ends a handoff whose install failed. Returns `true` when a quit was
    /// deferred meanwhile: the caller exits instead of restoring the app.
    pub fn handoff_failed(&self) -> bool {
        let (before, _) = self.transition(|state| match state {
            HANDOFF_EXIT => QUITTING,
            HANDOFF => RUNNING,
            other => other,
        });
        before == HANDOFF_EXIT
    }

    /// Whether the shell is quitting or handing off to an installer.
    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::SeqCst) != RUNNING
    }

    /// Whether the sidecar may be started: never while quitting or while an
    /// install has stopped it on purpose.
    pub fn may_spawn_sidecar(&self) -> bool {
        !self.is_set()
    }

    /// What the close button does, given the tray setting. While quitting it
    /// always closes (hiding would keep the process alive); during a handoff
    /// it hides the window and defers the quit.
    pub fn on_close_requested(&self, keep_in_tray: bool) -> CloseAction {
        match self.0.load(Ordering::SeqCst) {
            HANDOFF | HANDOFF_EXIT => {
                if self.request_exit() == ExitRequest::Defer {
                    CloseAction::HideUntilHandoffEnds
                } else {
                    CloseAction::Close
                }
            }
            QUITTING => CloseAction::Close,
            _ if keep_in_tray => CloseAction::HideToTray,
            _ => CloseAction::Close,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_handoff_at_a_time_and_none_while_quitting() {
        let state = Quitting::default();
        assert!(!state.is_set());
        assert!(state.begin_handoff());
        assert!(!state.begin_handoff(), "a second install must not start");
        assert!(state.is_set());
        assert!(!state.handoff_failed());
        assert!(!state.is_set(), "a failed install gives the app back");

        assert_eq!(state.request_exit(), ExitRequest::Proceed);
        assert!(!state.begin_handoff(), "no install once quitting");
    }

    #[test]
    fn a_quit_during_the_handoff_is_deferred_then_carried_out() {
        let state = Quitting::default();
        assert!(state.begin_handoff());
        assert_eq!(state.request_exit(), ExitRequest::Defer);
        assert_eq!(state.request_exit(), ExitRequest::Defer);
        assert!(state.handoff_failed(), "the failed install exits instead");
        assert!(state.is_set());
        assert_eq!(state.request_exit(), ExitRequest::Proceed);
    }

    #[test]
    fn the_sidecar_is_not_respawned_while_quitting_or_handing_off() {
        let state = Quitting::default();
        assert!(state.may_spawn_sidecar());
        assert!(state.begin_handoff());
        assert!(!state.may_spawn_sidecar());
        state.handoff_failed();
        assert!(state.may_spawn_sidecar(), "a failed install restarts it");
        state.request_exit();
        assert!(!state.may_spawn_sidecar());
    }

    #[test]
    fn close_to_tray_is_bypassed_while_quitting() {
        let state = Quitting::default();
        assert_eq!(state.on_close_requested(true), CloseAction::HideToTray);
        assert_eq!(state.on_close_requested(false), CloseAction::Close);
        state.request_exit();
        assert_eq!(state.on_close_requested(true), CloseAction::Close);
    }

    #[test]
    fn closing_during_the_handoff_hides_and_defers_the_quit() {
        let state = Quitting::default();
        assert!(state.begin_handoff());
        assert_eq!(
            state.on_close_requested(false),
            CloseAction::HideUntilHandoffEnds
        );
        assert!(state.handoff_failed(), "the close is honoured afterwards");
    }
}
