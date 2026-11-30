//! Stopping a local daemon and waiting until it has really let go.
//!
//! Killing the sidecar and moving on is not enough. On Windows the installer
//! cannot replace a running `h4rnd.exe`, and on every platform a relaunched app
//! that finds the old daemon still answering on `127.0.0.1:47800` connects to
//! the old version. So a stop asks politely first (the daemon handles SIGTERM:
//! it ends harness sessions and terminals), waits a bounded time for the
//! process to exit and the port to go quiet, and only then forces it.
//!
//! The waiting logic is generic over [`StopTarget`] so it can be tested with a
//! fake process and a fake port.

use std::thread::sleep;
use std::time::{Duration, Instant};

use crate::leftovers::Identity;

/// Budget for a normal quit: short, so closing h4rn stays quick.
pub const QUIT_STOP_TIMEOUT: Duration = Duration::from_secs(3);

/// Budget before an update install: the installer needs the binary free.
pub const UPDATE_STOP_TIMEOUT: Duration = Duration::from_secs(8);

/// How often exit and the port are polled.
pub const STOP_POLL: Duration = Duration::from_millis(100);

/// Extra time a forced stop gets to take effect.
const FORCE_GRACE: Duration = Duration::from_secs(1);

/// A process (and whatever it started) the shell can stop.
pub trait StopTarget {
    /// Asks it to shut down cleanly. Returns `false` when this platform has no
    /// graceful route, in which case the caller forces it straight away.
    fn request_stop(&mut self) -> bool;
    /// Whether it has exited.
    fn has_exited(&self) -> bool;
    /// Ends it, and its children, now.
    fn force_stop(&mut self);
    /// After a clean exit, ends any children the process left behind.
    fn sweep(&mut self) {}
}

/// How a stop ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopOutcome {
    /// It exited after the graceful request.
    Graceful,
    /// It had to be forced and then exited.
    Forced,
    /// Even the forced stop did not end it within the grace period.
    StillRunning,
}

/// What [`stop_and_wait`] observed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StopReport {
    pub outcome: StopOutcome,
    /// Whether the port stopped answering before the deadline.
    pub port_released: bool,
}

/// Stops `target` and waits up to `timeout` for it to exit and for
/// `port_answers` to turn false, forcing it when the graceful stop runs out.
///
/// The whole call is bounded by `timeout` plus a short grace after a forced
/// stop, so a quit can never hang on a daemon that ignores signals.
pub fn stop_and_wait(
    target: &mut dyn StopTarget,
    port_answers: &dyn Fn() -> bool,
    timeout: Duration,
    poll: Duration,
) -> StopReport {
    let deadline = Instant::now() + timeout;
    let mut outcome = StopOutcome::Graceful;

    if target.request_stop() {
        while !target.has_exited() && Instant::now() < deadline {
            sleep(poll);
        }
    }

    if !target.has_exited() {
        outcome = StopOutcome::Forced;
        target.force_stop();
        let grace = Instant::now() + FORCE_GRACE;
        while !target.has_exited() && Instant::now() < grace {
            sleep(poll);
        }
        if !target.has_exited() {
            outcome = StopOutcome::StillRunning;
        }
    } else {
        target.sweep();
    }

    let port_deadline = deadline.max(Instant::now() + poll);
    let mut port_released = !port_answers();
    while !port_released && Instant::now() < port_deadline {
        sleep(poll);
        port_released = !port_answers();
    }

    StopReport {
        outcome,
        port_released,
    }
}

/// Waits up to `timeout` for `port_answers` to turn false.
pub fn wait_for_port_release(
    port_answers: &dyn Fn() -> bool,
    timeout: Duration,
    poll: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if !port_answers() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        sleep(poll);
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

    fn force_stop(&mut self) {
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

    fn force_stop(&mut self) {
        // `/T` takes the harness processes it started with it. The open
        // handle keeps the pid from being reused, so this is still the
        // verified process.
        let _ = hidden_command("taskkill")
            .args(["/PID", &self.pid.to_string(), "/T", "/F"])
            .output();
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

        fn force_stop(&mut self) {
            self.forced.set(true);
            self.exited.set(true);
        }
    }

    const FAST: Duration = Duration::from_millis(1);

    #[test]
    fn a_daemon_that_honours_sigterm_stops_gracefully() {
        let mut process = FakeProcess::new(true, Some(3));
        let exited = process.exited.clone();
        let port = move || !exited.get();
        let report = stop_and_wait(&mut process, &port, Duration::from_secs(2), FAST);
        assert_eq!(report.outcome, StopOutcome::Graceful);
        assert!(report.port_released);
    }

    #[test]
    fn a_daemon_that_ignores_sigterm_is_forced_after_the_timeout() {
        let mut process = FakeProcess::new(true, None);
        let forced = process.forced.clone();
        let started = Instant::now();
        let report = stop_and_wait(&mut process, &|| false, Duration::from_millis(40), FAST);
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
        let report = stop_and_wait(&mut process, &|| false, Duration::from_secs(5), FAST);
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
        let report = stop_and_wait(&mut process, &port, Duration::from_secs(2), FAST);
        assert!(report.port_released);
        assert!(probes.get() >= 4);
    }

    #[test]
    fn a_port_that_never_closes_is_reported_not_waited_on_forever() {
        let mut process = FakeProcess::new(true, Some(1));
        let started = Instant::now();
        let report = stop_and_wait(&mut process, &|| true, Duration::from_millis(30), FAST);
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
            Duration::from_secs(2),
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
        let report = stop_and_wait(&mut target, &|| false, Duration::from_secs(3), FAST);
        assert_eq!(report.outcome, StopOutcome::Graceful);
        assert!(reaper.join().unwrap().is_ok());
    }
}
