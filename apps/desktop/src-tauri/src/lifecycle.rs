//! Whether the shell is on its way out.
//!
//! An update install stops the daemon, hands the bundle to the installer and
//! relaunches. While that runs nothing may undo it: the close button must not
//! hide the window to the tray, background update checks must not start, a
//! second install must not begin, and a page asking for daemon endpoints must
//! not start the sidecar again. Every one of those reads this flag.

use std::sync::atomic::{AtomicBool, Ordering};

/// Set once the shell has started quitting (an update install or a real quit).
#[derive(Default)]
pub struct Quitting(AtomicBool);

impl Quitting {
    /// Marks the shell as quitting. Returns `false` when it already was.
    pub fn begin(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }

    /// Clears the flag after an install that failed, so the app keeps working.
    pub fn cancel(&self) {
        self.0.store(false, Ordering::SeqCst);
    }

    /// Whether the shell is quitting.
    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begin_admits_one_caller_until_cancelled() {
        let quitting = Quitting::default();
        assert!(!quitting.is_set());
        assert!(quitting.begin());
        assert!(!quitting.begin(), "a second install must not start");
        assert!(quitting.is_set());
        quitting.cancel();
        assert!(!quitting.is_set());
        assert!(quitting.begin());
    }
}
