//! Stopping a local daemon and waiting until it has really let go.
//!
//! Killing the sidecar and moving on is not enough. On Windows the installer
//! cannot replace a running `h4rnd.exe`, and on every platform a relaunched app
//! that finds the old daemon still answering on `127.0.0.1:47800` connects to
//! the old version. So a stop asks politely first (the daemon handles SIGTERM:
//! it ends harness sessions and terminals), waits a bounded time for the
//! process to exit and the port to go quiet, and only then forces it.
//!
//! Every step runs under one deadline. Nothing here blocks on the process: a
//! forced stop only sends the kill (a blocking kill-and-wait runs on its own
//! thread), exit is observed by polling, a process listing that does not
//! answer in time counts as failed, and a helper command is killed when the
//! deadline passes. So a normal quit stays within a few seconds even when the
//! daemon, or the OS, is stuck.
//!
//! The waiting logic is generic over [`StopTarget`] so it can be tested with a
//! fake process and a fake port.

use std::sync::mpsc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use crate::leftovers::Identity;

/// Budget for a normal quit, start to finish: closing h4rn stays quick.
pub const QUIT_STOP_BUDGET: Duration = Duration::from_millis(3_500);

/// Budget before an update install: the installer needs the binary free.
pub const UPDATE_STOP_BUDGET: Duration = Duration::from_secs(8);

/// How often exit and the port are polled.
pub const STOP_POLL: Duration = Duration::from_millis(100);

/// The part of a budget kept back for a forced stop to take effect.
const FORCE_GRACE: Duration = Duration::from_secs(1);

/// A process (and whatever it started) the shell can stop.
pub trait StopTarget {
    /// Asks it to shut down cleanly. Returns `false` when this platform has no
    /// graceful route, in which case the caller forces it straight away.
    fn request_stop(&mut self) -> bool;
    /// Whether it has exited. Must not block.
    fn has_exited(&self) -> bool;
    /// Ends it, and its children. Must return by `deadline` and must not
    /// claim success: the caller polls [`StopTarget::has_exited`].
    fn force_stop(&mut self, deadline: Instant);
    /// After a clean exit, ends any children the process left behind,
    /// without waiting.
    fn sweep(&mut self) {}
}

/// How a stop ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopOutcome {
    /// It exited after the graceful request.
    Graceful,
    /// It had to be forced and then exited.
    Forced,
    /// It had not exited when the deadline passed, even after being forced.
    StillRunning,
}

/// What [`stop_and_wait`] observed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StopReport {
    pub outcome: StopOutcome,
    /// Whether the port stopped answering before the deadline.
    pub port_released: bool,
}

/// Sleeps one poll, or less when the deadline is closer.
fn nap(deadline: Instant, poll: Duration) {
    let left = deadline.saturating_duration_since(Instant::now());
    if !left.is_zero() {
        sleep(poll.min(left));
    }
}

/// Stops `target` and waits until `deadline` for it to exit and for
/// `port_answers` to turn false, forcing it when the graceful stop runs out.
///
/// The graceful wait leaves [`FORCE_GRACE`] (at most half the budget) for a
/// forced stop, and nothing waits past `deadline` apart from one last probe,
/// so a quit can never hang on a daemon that ignores signals.
pub fn stop_and_wait(
    target: &mut dyn StopTarget,
    port_answers: &dyn Fn() -> bool,
    deadline: Instant,
    poll: Duration,
) -> StopReport {
    let budget = deadline.saturating_duration_since(Instant::now());
    let graceful_until = deadline - FORCE_GRACE.min(budget / 2);
    let mut outcome = StopOutcome::Graceful;

    if target.request_stop() {
        while !target.has_exited() && Instant::now() < graceful_until {
            nap(graceful_until, poll);
        }
    }

    if !target.has_exited() {
        outcome = StopOutcome::Forced;
        target.force_stop(deadline);
        while !target.has_exited() && Instant::now() < deadline {
            nap(deadline, poll);
        }
        if !target.has_exited() {
            outcome = StopOutcome::StillRunning;
        }
    } else {
        target.sweep();
    }

    let port_released = wait_for_port_release(port_answers, deadline, poll);
    StopReport {
        outcome,
        port_released,
    }
}

/// Waits until `deadline` for `port_answers` to turn false.
pub fn wait_for_port_release(
    port_answers: &dyn Fn() -> bool,
    deadline: Instant,
    poll: Duration,
) -> bool {
    loop {
        if !port_answers() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        nap(deadline, poll);
    }
}

/// Runs `work` on its own thread and gives up on it at `deadline`.
///
/// For OS queries that normally answer at once but can stall (a process
/// listing on a loaded machine): the caller treats `None` as "could not
/// tell", and an abandoned thread ends on its own when the query returns.
pub fn within<T: Send + 'static>(
    deadline: Instant,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (sender, receiver) = mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("h4rn-stop-query".to_owned())
        .spawn(move || {
            let _ = sender.send(work());
        });
    if spawned.is_err() {
        return None;
    }
    receiver
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
}

/// Runs a helper command until `deadline`, killing it if it is still running
/// then. Returns whether it finished successfully in time.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn run_bounded(command: &mut std::process::Command, deadline: Instant) -> bool {
    let Ok(mut child) = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => nap(deadline, Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// A daemon this shell did not spawn, known by its pid and verified to run
/// this install's bundled binary (see `leftovers`).
///
/// Used for a bundled `h4rnd` left running by an earlier launch (for example
/// one that crashed, or an update that failed before this fix): on Windows the
/// installer cannot replace the binary while it runs.
pub struct PidTarget {
    pid: u32,
    #[cfg_attr(windows, allow(dead_code))]
    identity: Identity,
    /// Held open so the pid cannot be reused while it is being stopped.
    #[cfg(windows)]
    handle: crate::leftovers::ProcessHandle,
}

impl PidTarget {
    /// `None` when `pid` is not, or no longer, this install's daemon run by
    /// this user: nothing is ever signalled without that check.
    #[cfg(not(windows))]
    pub fn new(pid: u32, identity: Identity) -> Option<Self> {
        identity.matches(pid).then_some(Self { pid, identity })
    }

    /// `None` when `pid` is not, or no longer, this install's daemon in this
    /// logon session: nothing is ever terminated without that check.
    #[cfg(windows)]
    pub fn new(pid: u32, identity: Identity) -> Option<Self> {
        let handle = crate::leftovers::ProcessHandle::open(pid, true)?;
        identity.matches_handle(pid, &handle).then_some(Self {
            pid,
            identity,
            handle,
        })
    }
}

#[cfg(unix)]
impl StopTarget for PidTarget {
    fn request_stop(&mut self) -> bool {
        // Checked again right before the signal: the pid may have been reused.
        if self.identity.matches(self.pid) {
            signal_tree(self.pid, libc::SIGTERM);
        }
        true
    }

    fn has_exited(&self) -> bool {
        // Once the pid no longer runs the daemon, the daemon is gone.
        !pid_alive(self.pid) || !self.identity.matches(self.pid)
    }

    fn force_stop(&mut self, _deadline: Instant) {
        if self.identity.matches(self.pid) {
            signal_tree(self.pid, libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
impl StopTarget for PidTarget {
    fn request_stop(&mut self) -> bool {
        // The daemon runs without a console window and the shell is a GUI
        // process, so there is no Ctrl-C route to it; force it instead.
        false
    }

    fn has_exited(&self) -> bool {
        self.handle.has_exited()
    }

    fn force_stop(&mut self, deadline: Instant) {
        // `/T` takes the harness processes it started with it. The open
        // handle keeps the pid from being reused, so this is still the
        // verified process. taskkill gets half of what is left at most, then
        // the process itself is ended directly.
        let left = deadline.saturating_duration_since(Instant::now());
        run_bounded(
            hidden_command("taskkill").args(["/PID", &self.pid.to_string(), "/T", "/F"]),
            Instant::now() + left / 2,
        );
        if let Err(error) = self.handle.terminate() {
            crate::diagnostics::warn(&format!(
                "could not end the leftover h4rnd (pid {}): {error}",
                self.pid
            ));
        }
    }
}

/// Sends `signal` to the process group `pid` leads, or to `pid` alone when it
/// does not lead one. The shell spawns the sidecar as a group leader, so this
/// reaches the harness processes the daemon started too.
#[cfg(unix)]
pub fn signal_tree(pid: u32, signal: libc::c_int) {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return;
    };
    if pid <= 0 {
        return;
    }
    // SAFETY: plain syscalls on a positive pid; errors (ESRCH) are ignored.
    unsafe {
        if libc::getpgid(pid) == pid {
            libc::killpg(pid, signal);
        } else {
            libc::kill(pid, signal);
        }
    }
}

/// Whether a process with this pid exists.
#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only checks for existence and permission.
    pid > 0 && unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(windows)]
fn hidden_command(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = std::process::Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    /// A process that exits a set number of polls after a stop request, or
    /// only when forced.
    struct FakeProcess {
        graceful: bool,
        /// Whether a forced stop takes effect (a failed kill does not).
        killable: bool,
        exits_after_polls: Option<u32>,
        polls: Cell<u32>,
        stop_requested: bool,
        forced: Rc<Cell<bool>>,
        exited: Rc<Cell<bool>>,
    }

    impl FakeProcess {
        fn new(graceful: bool, exits_after_polls: Option<u32>) -> Self {
            Self {
                graceful,
                killable: true,
                exits_after_polls,
                polls: Cell::new(0),
                stop_requested: false,
                forced: Rc::new(Cell::new(false)),
                exited: Rc::new(Cell::new(false)),
            }
        }
    }

    impl StopTarget for FakeProcess {
        fn request_stop(&mut self) -> bool {
            self.stop_requested = self.graceful;
            self.graceful
        }

        fn has_exited(&self) -> bool {
            if self.exited.get() {
                return true;
            }
            if self.stop_requested {
                let polls = self.polls.get() + 1;
                self.polls.set(polls);
                if self.exits_after_polls.is_some_and(|limit| polls >= limit) {
                    self.exited.set(true);
                }
            }
            self.exited.get()
        }

        fn force_stop(&mut self, _deadline: Instant) {
            self.forced.set(true);
            if self.killable {
                self.exited.set(true);
            }
        }
    }

    const FAST: Duration = Duration::from_millis(1);

    fn in_(budget: Duration) -> Instant {
        Instant::now() + budget
    }

    #[test]
    fn a_daemon_that_honours_sigterm_stops_gracefully() {
        let mut process = FakeProcess::new(true, Some(3));
        let exited = process.exited.clone();
        let port = move || !exited.get();
        let report = stop_and_wait(&mut process, &port, in_(Duration::from_secs(2)), FAST);
        assert_eq!(report.outcome, StopOutcome::Graceful);
        assert!(report.port_released);
    }

    #[test]
    fn a_daemon_that_ignores_sigterm_is_forced_after_the_timeout() {
        let mut process = FakeProcess::new(true, None);
        let forced = process.forced.clone();
        let started = Instant::now();
        let report = stop_and_wait(
            &mut process,
            &|| false,
            in_(Duration::from_millis(40)),
            FAST,
        );
        assert_eq!(report.outcome, StopOutcome::Forced);
        assert!(forced.get());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "must stay bounded"
        );
    }

    #[test]
    fn without_a_graceful_route_the_daemon_is_forced_at_once() {
        let mut process = FakeProcess::new(false, None);
        let started = Instant::now();
        let report = stop_and_wait(&mut process, &|| false, in_(Duration::from_secs(5)), FAST);
        assert_eq!(report.outcome, StopOutcome::Forced);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn waits_for_the_port_to_stop_answering() {
        let mut process = FakeProcess::new(true, Some(1));
        let probes = Cell::new(0);
        let port = || {
            probes.set(probes.get() + 1);
            probes.get() < 4
        };
        let report = stop_and_wait(&mut process, &port, in_(Duration::from_secs(2)), FAST);
        assert!(report.port_released);
        assert!(probes.get() >= 4);
    }

    #[test]
    fn a_port_that_never_closes_is_reported_not_waited_on_forever() {
        let mut process = FakeProcess::new(true, Some(1));
        let started = Instant::now();
        let report = stop_and_wait(&mut process, &|| true, in_(Duration::from_millis(30)), FAST);
        assert!(!report.port_released);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_real_listener_is_seen_until_it_closes() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let open =
            || std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok();
        assert!(open());
        drop(listener);
        assert!(wait_for_port_release(
            &open,
            in_(Duration::from_secs(2)),
            Duration::from_millis(10)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_real_child_is_stopped_with_sigterm() {
        use std::os::unix::process::CommandExt;
        let child = std::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id();
        // Reap in the background so the exited child does not linger as a zombie.
        let reaper = std::thread::spawn(move || {
            let mut child = child;
            child.wait()
        });
        let sleep = std::fs::read_link(format!("/proc/{pid}/exe"))
            .unwrap_or_else(|_| std::path::PathBuf::from("/bin/sleep"));
        let mut target =
            PidTarget::new(pid, Identity::for_binary(&sleep)).expect("the child runs sleep");
        let report = stop_and_wait(&mut target, &|| false, in_(Duration::from_secs(3)), FAST);
        assert_eq!(report.outcome, StopOutcome::Graceful);
        assert!(reaper.join().unwrap().is_ok());
    }

    #[test]
    fn a_kill_that_does_not_take_is_reported_by_the_deadline() {
        // The old force_stop marked the sidecar exited even when kill()
        // failed; a stop now reports what it saw.
        let mut process = FakeProcess::new(true, None);
        process.killable = false;
        let started = Instant::now();
        let report = stop_and_wait(&mut process, &|| true, in_(Duration::from_millis(80)), FAST);
        assert_eq!(report.outcome, StopOutcome::StillRunning);
        assert!(process.forced.get());
        assert!(!report.port_released);
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn the_graceful_wait_leaves_time_to_force() {
        // A daemon that ignores SIGTERM is forced before the deadline, not
        // after it: the whole stop fits in the budget.
        let mut process = FakeProcess::new(true, None);
        let started = Instant::now();
        let report = stop_and_wait(
            &mut process,
            &|| false,
            in_(Duration::from_millis(200)),
            FAST,
        );
        assert_eq!(report.outcome, StopOutcome::Forced);
        assert!(started.elapsed() < Duration::from_millis(400));
    }

    #[test]
    fn a_stalled_query_is_abandoned_at_the_deadline() {
        let started = Instant::now();
        let answer = within(in_(Duration::from_millis(50)), || {
            sleep(Duration::from_secs(5));
            1
        });
        assert_eq!(answer, None);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(within(in_(Duration::from_secs(5)), || 7), Some(7));
    }

    #[cfg(unix)]
    #[test]
    fn a_stuck_helper_command_is_killed_at_the_deadline() {
        let started = Instant::now();
        let finished = run_bounded(
            std::process::Command::new("sleep").arg("30"),
            in_(Duration::from_millis(100)),
        );
        assert!(!finished);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(run_bounded(
            &mut std::process::Command::new("true"),
            in_(Duration::from_secs(5))
        ));
    }
}
