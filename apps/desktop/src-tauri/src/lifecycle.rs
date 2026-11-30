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
//!
//! Starting the sidecar and stopping it go through one [`SpawnGate`]: the
//! "may it start?" check and the registration of the new process happen
//! under it, and a stop waits there (until its deadline) for a launch in
//! between before it looks for processes. So a spawn can never slip in after
//! a stop has looked: it is either seen by the stop, or stops itself.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::Instant;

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

/// Serializes starting the sidecar with stopping it.
///
/// Without it, a page asking for endpoints could pass the quitting check,
/// pause, and spawn `h4rnd` after an update's stop had already listed and
/// stopped every daemon: the installer would find the binary locked again.
///
/// A launch is admitted under the gate, creates its process with the gate
/// open (process creation can be slow, and a stop must never wait on it
/// without a bound), and settles under the gate again. A stop that begins in
/// between waits for the settle until its deadline ([`SpawnGate::close`]); if
/// the time runs out first, the launch is told to stop what it started
/// instead of keeping it ([`Settle::Stop`]).
#[derive(Default)]
pub struct SpawnGate {
    state: Mutex<GateState>,
    settled: Condvar,
}

#[derive(Default)]
struct GateState {
    /// A launch was admitted and has not settled yet.
    in_flight: bool,
    /// A stop stopped waiting for that launch before it settled.
    abandoned: bool,
}

/// How an admitted launch ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Settle {
    /// Keep the process: register it where a stop will find it.
    Keep,
    /// A stop gave up waiting for this launch and has looked already: stop
    /// the process instead of keeping it.
    Stop,
}

/// Clears the in-flight mark if a launch unwinds before it settles, so the
/// gate never stays shut.
struct Launching<'a> {
    gate: &'a SpawnGate,
    settled: bool,
}

impl Drop for Launching<'_> {
    fn drop(&mut self) {
        if !self.settled {
            *self.gate.hold() = GateState::default();
            self.gate.settled.notify_all();
        }
    }
}

impl SpawnGate {
    fn hold(&self) -> MutexGuard<'_, GateState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Runs `launch` only while `quitting` still allows a sidecar, then
    /// `settle` with its result under the gate. `settle` must register the
    /// process where a stop will find it on [`Settle::Keep`], and stop it on
    /// [`Settle::Stop`]. `None` when the sidecar may not start.
    ///
    /// Waits for a launch already in flight first. Never call it on the UI
    /// thread: that wait is as long as process creation.
    pub fn spawn_if_allowed<T, R>(
        &self,
        quitting: &Quitting,
        launch: impl FnOnce() -> T,
        settle: impl FnOnce(T, Settle) -> R,
    ) -> Option<R> {
        let mut state = self.hold();
        while state.in_flight {
            state = self
                .settled
                .wait(state)
                .unwrap_or_else(|poison| poison.into_inner());
        }
        if !quitting.may_spawn_sidecar() {
            return None;
        }
        state.in_flight = true;
        drop(state);

        let mut launching = Launching {
            gate: self,
            settled: false,
        };
        let launched = launch();

        let mut state = self.hold();
        let how = if std::mem::take(&mut state.abandoned) {
            Settle::Stop
        } else {
            Settle::Keep
        };
        let result = settle(launched, how);
        state.in_flight = false;
        launching.settled = true;
        drop(state);
        self.settled.notify_all();
        Some(result)
    }

    /// Waits, until `deadline`, for a launch that was admitted before the
    /// quit or handoff began to settle. Call it after the state is set and
    /// before looking for processes to stop: every later launch sees the
    /// state and stands down.
    ///
    /// `false` when the launch was still in flight at `deadline`. It will
    /// stop its own process when it settles, but this stop could not see
    /// it: an update must not install on that.
    pub fn close(&self, deadline: Instant) -> bool {
        let mut state = self.hold();
        while state.in_flight {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                state.abandoned = true;
                return false;
            }
            state = self
                .settled
                .wait_timeout(state, left)
                .map(|(state, _)| state)
                .unwrap_or_else(|poison| poison.into_inner().0);
        }
        true
    }
}

/// A value read by running the bundled binary (its access token), from
/// `cache` when it was read before.
///
/// Running the binary is a launch like starting the sidecar: on Windows it
/// locks `h4rnd.exe` while it runs. So it goes through `gate`, and once a
/// quit or an install handoff has begun it does not run at all: the cached
/// value or `None`.
pub fn cached_or_launch(
    cache: &Mutex<Option<String>>,
    gate: &SpawnGate,
    quitting: &Quitting,
    launch: impl FnOnce() -> Option<String>,
) -> Option<String> {
    let cached = |cache: &Mutex<Option<String>>| {
        cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    };
    if let Some(value) = cached(cache) {
        return Some(value);
    }
    let value = gate
        .spawn_if_allowed(quitting, launch, |value, _| value)
        .flatten()?;
    Some(
        cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get_or_insert(value)
            .clone(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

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

    /// A fake spawner admitted by `gate` that pauses between creating its
    /// process (pid 4242) and settling. Returns the thread, a receiver that
    /// fires once it is paused, and the sender that resumes it.
    #[allow(clippy::type_complexity)]
    fn paused_spawner(
        quitting: &Arc<Quitting>,
        gate: &Arc<SpawnGate>,
        registered: &Arc<Mutex<Vec<u32>>>,
        stopped: &Arc<Mutex<Vec<u32>>>,
    ) -> (
        std::thread::JoinHandle<Option<Settle>>,
        mpsc::Receiver<()>,
        mpsc::Sender<()>,
    ) {
        let (entered_tx, entered) = mpsc::channel();
        let (resume, resume_rx) = mpsc::channel::<()>();
        let (quitting, gate) = (quitting.clone(), gate.clone());
        let (registered, stopped) = (registered.clone(), stopped.clone());
        let spawner = std::thread::spawn(move || {
            gate.spawn_if_allowed(
                &quitting,
                || {
                    entered_tx.send(()).unwrap();
                    resume_rx.recv().unwrap();
                    4242
                },
                |pid, settle| {
                    match settle {
                        Settle::Keep => registered.lock().unwrap().push(pid),
                        Settle::Stop => stopped.lock().unwrap().push(pid),
                    }
                    settle
                },
            )
        });
        (spawner, entered, resume)
    }

    #[test]
    fn a_spawn_paused_after_its_check_registers_before_the_stop_looks() {
        let quitting = Arc::new(Quitting::default());
        let gate = Arc::new(SpawnGate::default());
        let registered = Arc::new(Mutex::new(Vec::<u32>::new()));
        let stopped = Arc::new(Mutex::new(Vec::<u32>::new()));
        let (spawner, entered, resume) = paused_spawner(&quitting, &gate, &registered, &stopped);
        entered.recv().unwrap();

        // The update's stop begins meanwhile.
        assert!(quitting.begin_handoff());
        let (seen_tx, seen) = mpsc::channel();
        let stopper = {
            let (gate, registered) = (gate.clone(), registered.clone());
            std::thread::spawn(move || {
                let settled = gate.close(Instant::now() + Duration::from_secs(10));
                seen_tx
                    .send((settled, registered.lock().unwrap().clone()))
                    .unwrap();
            })
        };
        assert!(
            seen.recv_timeout(Duration::from_millis(100)).is_err(),
            "the stop must not look while a spawn is between check and registration"
        );
        resume.send(()).unwrap();
        assert_eq!(
            seen.recv().unwrap(),
            (true, vec![4242]),
            "the stop finds the new process"
        );
        assert_eq!(spawner.join().unwrap(), Some(Settle::Keep));
        stopper.join().unwrap();
        assert!(stopped.lock().unwrap().is_empty());

        // Every spawn after the stop began stands down.
        assert_eq!(gate.spawn_if_allowed(&quitting, || (), |(), _| ()), None);
    }

    #[test]
    fn a_stop_waits_for_a_slow_spawn_only_until_its_deadline() {
        let quitting = Arc::new(Quitting::default());
        let gate = Arc::new(SpawnGate::default());
        let registered = Arc::new(Mutex::new(Vec::<u32>::new()));
        let stopped = Arc::new(Mutex::new(Vec::<u32>::new()));
        let (spawner, entered, resume) = paused_spawner(&quitting, &gate, &registered, &stopped);
        entered.recv().unwrap();

        assert!(quitting.begin_handoff());
        let started = Instant::now();
        assert!(
            !gate.close(started + Duration::from_millis(50)),
            "a launch still in flight at the deadline is reported"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "the stop does not wait past its deadline"
        );

        // The launch finishes after the stop has looked: it stops its
        // process instead of registering it.
        resume.send(()).unwrap();
        assert_eq!(spawner.join().unwrap(), Some(Settle::Stop));
        assert!(registered.lock().unwrap().is_empty());
        assert_eq!(*stopped.lock().unwrap(), [4242]);

        // The gate is open again for the next stop, and a failed install
        // lets the sidecar start again, kept this time.
        assert!(gate.close(Instant::now()));
        quitting.handoff_failed();
        assert_eq!(
            gate.spawn_if_allowed(&quitting, || 7, |pid, settle| (pid, settle)),
            Some((7, Settle::Keep))
        );
    }

    #[test]
    fn an_uncached_token_is_not_read_during_the_handoff() {
        let quitting = Quitting::default();
        let gate = SpawnGate::default();
        let cache = Mutex::new(None);
        let launches = std::cell::Cell::new(0);
        let read = || {
            launches.set(launches.get() + 1);
            Some("token".to_owned())
        };

        assert!(quitting.begin_handoff());
        assert_eq!(cached_or_launch(&cache, &gate, &quitting, read), None);
        assert_eq!(launches.get(), 0, "the bundled binary must not run");

        quitting.handoff_failed();
        assert_eq!(
            cached_or_launch(&cache, &gate, &quitting, read).as_deref(),
            Some("token")
        );
        assert_eq!(launches.get(), 1);

        // Once read, a quit still gets the token, without a launch.
        quitting.request_exit();
        assert_eq!(
            cached_or_launch(&cache, &gate, &quitting, read).as_deref(),
            Some("token")
        );
        assert_eq!(launches.get(), 1);
    }

    #[test]
    fn a_token_read_in_flight_holds_the_stop_until_it_ends() {
        let quitting = Arc::new(Quitting::default());
        let gate = Arc::new(SpawnGate::default());
        let (entered_tx, entered) = mpsc::channel();
        let (resume, resume_rx) = mpsc::channel::<()>();
        let reader = {
            let (quitting, gate) = (quitting.clone(), gate.clone());
            std::thread::spawn(move || {
                cached_or_launch(&Mutex::new(None), &gate, &quitting, || {
                    entered_tx.send(()).unwrap();
                    resume_rx.recv().unwrap();
                    Some("token".to_owned())
                })
            })
        };
        entered.recv().unwrap();
        assert!(quitting.begin_handoff());
        assert!(
            !gate.close(Instant::now() + Duration::from_millis(30)),
            "an install must not go ahead while `h4rnd token` may still run"
        );
        resume.send(()).unwrap();
        assert_eq!(reader.join().unwrap().as_deref(), Some("token"));
        assert!(gate.close(Instant::now()));
    }

    #[test]
    fn closing_an_idle_gate_does_not_wait() {
        let gate = SpawnGate::default();
        assert!(gate.close(Instant::now()));
    }

    #[test]
    fn a_launch_that_panics_does_not_leave_the_gate_shut() {
        let quitting = Quitting::default();
        let gate = SpawnGate::default();
        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            gate.spawn_if_allowed(&quitting, || panic!("spawn failed"), |(), _| ())
        }));
        assert!(unwound.is_err());
        assert!(gate.close(Instant::now()));
        assert_eq!(gate.spawn_if_allowed(&quitting, || 1, |n, _| n), Some(1));
    }
}
