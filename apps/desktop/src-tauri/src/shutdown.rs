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

use crate::leftovers::{BinaryLock, Identity};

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

/// Runs a helper command until `deadline` and returns its standard output
/// when it succeeded in time; kills it at the deadline. For short commands
/// with little output (it is read after the exit).
pub fn output_bounded(mut command: std::process::Command, deadline: Instant) -> Option<Vec<u8>> {
    use std::io::Read;

    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut output = Vec::new();
                child.stdout.take()?.read_to_end(&mut output).ok()?;
                return status.success().then_some(output);
            }
            Ok(None) if Instant::now() < deadline => nap(deadline, Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The steps of the stop before an update install, as operations, so their
/// order and the decision can be tested with fakes.
pub trait UpdateStop {
    /// Stops the sidecar this shell spawned; `None` when there is none. Waits
    /// for the process only, not for the port: the port gets what is left
    /// once every process is verified gone. An error when a launch of the
    /// sidecar was still starting at `deadline`, so the stop could not see it.
    fn stop_own(&mut self, deadline: Instant) -> Result<Option<StopReport>, UpdateStopError>;
    /// Live processes running this install's bundled daemon; an error when
    /// that cannot be told by the deadline.
    fn find_bundled(&mut self, deadline: Instant) -> Result<Vec<u32>, String>;
    /// Stops one of them.
    fn stop_bundled(&mut self, pid: u32, deadline: Instant) -> StopOutcome;
    /// Whether a live process still holds the bundled binary (the Windows
    /// file lock). Must not block long: it is polled.
    fn binary_lock(&mut self) -> BinaryLock;
    /// Whether something answers on the daemon's port. Must not block long.
    fn port_answers(&self) -> bool;
}

/// Why the installer must not run yet. Every case is retryable: the app
/// keeps the download and starts the daemon again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateStopError {
    /// The sidecar this shell spawned did not exit.
    SidecarSurvived,
    /// A launch of the sidecar that began before the stop had not finished
    /// by the deadline. It stops its process itself when it does.
    LaunchInFlight,
    /// A process running the bundled daemon did not exit.
    BundledSurvived(u32),
    /// Whether the bundled daemon still runs could not be verified.
    Unverified(String),
    /// The bundled binary is still in use, so the installer could not
    /// replace it.
    BinaryInUse,
}

impl std::fmt::Display for UpdateStopError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SidecarSurvived => formatter.write_str("the h4rnd sidecar did not exit"),
            Self::LaunchInFlight => formatter.write_str("h4rnd was still starting"),
            Self::BundledSurvived(pid) => write!(formatter, "h4rnd (pid {pid}) did not exit"),
            Self::Unverified(reason) => {
                write!(formatter, "could not verify that h4rnd exited: {reason}")
            }
            Self::BinaryInUse => formatter.write_str("the h4rnd binary is still in use"),
        }
    }
}

/// What the stop before an update did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateStopped {
    /// How the shell's own sidecar ended, when there was one.
    pub own: Option<StopOutcome>,
    /// Pids of other processes running the bundled daemon that were stopped.
    pub leftovers: Vec<u32>,
    /// Whether the port went quiet by the deadline. A listener that is still
    /// there is not this install's daemon (every process running the bundled
    /// binary is verified gone), so it does not block the install.
    pub port_released: bool,
    /// The binary's lock could not be probed ([`BinaryLock::Unknown`]) and
    /// the install went ahead on the process checks alone.
    pub lock_unverified: bool,
}

/// Stops everything of this install that the installer would trip over, and
/// verifies it, all by `deadline`. `Ok` only when nothing runs the bundled
/// daemon any more (and on Windows its binary is not locked); otherwise the
/// installer must not run.
///
/// 1. Stop the sidecar this shell spawned. If it did not exit, or a launch of
///    it was still starting at the deadline, stop here.
/// 2. Sweep: list every process running the bundled binary. This runs after
///    step 1 and skips nobody, so a sidecar that only looked stopped is
///    found as well.
/// 3. Stop each one.
/// 4. Verify: list again (a process may have started meanwhile) and check
///    the binary is free, polling until the deadline while it is in use: an
///    image can take a moment to unmap after the exit, and an antivirus scan
///    can hold the file briefly. Still in use at the deadline refuses.
/// 5. Decide. A lock that cannot be probed ([`BinaryLock::Unknown`]: a
///    per-machine install a standard user cannot write) does not refuse.
///    Every process in this session running the binary is already verified
///    gone by step 4; what is left could only be a daemon in another
///    Windows session or of another user, which this shell can neither see
///    nor stop, and the installer for such an install runs elevated and
///    reports a locked file itself. Refusing instead would make a
///    per-machine install impossible to update. It is logged.
/// 6. Only then, with whatever time is left, wait for the port to go quiet.
///    The process checks come first so a port held by some other daemon can
///    never use up the budget they need; the port's answer is reported, not
///    a reason to refuse.
pub fn stop_for_update(
    ops: &mut dyn UpdateStop,
    deadline: Instant,
    poll: Duration,
) -> Result<UpdateStopped, UpdateStopError> {
    let own = ops.stop_own(deadline)?.map(|report| report.outcome);
    if own == Some(StopOutcome::StillRunning) {
        return Err(UpdateStopError::SidecarSurvived);
    }

    let leftovers = ops
        .find_bundled(deadline)
        .map_err(UpdateStopError::Unverified)?;
    for pid in &leftovers {
        if ops.stop_bundled(*pid, deadline) == StopOutcome::StillRunning {
            return Err(UpdateStopError::BundledSurvived(*pid));
        }
    }

    let remaining = ops
        .find_bundled(deadline)
        .map_err(UpdateStopError::Unverified)?;
    if let Some(pid) = remaining.first() {
        return Err(UpdateStopError::BundledSurvived(*pid));
    }
    let lock = loop {
        match ops.binary_lock() {
            BinaryLock::InUse if Instant::now() < deadline => nap(deadline, poll),
            answer => break answer,
        }
    };
    if lock == BinaryLock::InUse {
        return Err(UpdateStopError::BinaryInUse);
    }
    let port_released = wait_for_port_release(&|| ops.port_answers(), deadline, poll);
    Ok(UpdateStopped {
        own,
        leftovers,
        port_released,
        lock_unverified: lock == BinaryLock::Unknown,
    })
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

    fn force_stop(&mut self, deadline: Instant) {
        if self.identity.matches(self.pid) {
            kill_descendants(self.pid, deadline);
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

/// Ends, best effort, every process below `pid` that the forced kill of its
/// process group would miss: harnesses such as Codex start process groups
/// of their own. Only this user's processes whose parent chain leads to
/// `pid` are touched, read before anything is killed; each is ended with
/// its group when it leads one, else alone.
///
/// Only for a forced stop. On the graceful path the daemon ends its harness
/// sessions itself. These processes never lock `h4rnd` on Unix, so this is
/// tidiness, not an install requirement: a scan that fails or runs out of
/// time leaves them to the OS. The scan gets at most half of what is left
/// of the deadline, so the kill keeps time to take effect.
#[cfg(unix)]
pub fn kill_descendants(pid: u32, deadline: Instant) {
    let scan_until = Instant::now() + deadline.saturating_duration_since(Instant::now()) / 2;
    let Some(Ok(table)) = within(scan_until, crate::leftovers::own_processes) else {
        return;
    };
    for child in crate::leftovers::descendants(pid, &table) {
        let Ok(child) = libc::pid_t::try_from(child) else {
            continue;
        };
        // SAFETY: plain syscalls on a positive pid; errors (ESRCH, EPERM)
        // are ignored. A group is only signalled when this descendant leads
        // it, so the shell's own group is never reached.
        unsafe {
            if child > 0 && libc::getpgid(child) == child {
                libc::killpg(child, libc::SIGKILL);
            } else if child > 0 {
                libc::kill(child, libc::SIGKILL);
            }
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

    #[cfg(target_os = "linux")]
    #[test]
    fn a_forced_stop_reaches_a_grandchild_in_a_group_of_its_own() {
        use std::os::unix::process::CommandExt;
        // A "daemon" leading its own group, whose child moves to a new
        // session and group the way a harness can.
        let mut daemon = std::process::Command::new("sh")
            .args(["-c", "setsid sleep 30 & wait"])
            .process_group(0)
            .spawn()
            .unwrap();
        let root = daemon.id();
        let started = Instant::now();
        let grandchild = loop {
            let table = crate::leftovers::own_processes().unwrap();
            if let Some(pid) = crate::leftovers::descendants(root, &table).first() {
                break *pid;
            }
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "no child appeared"
            );
            sleep(Duration::from_millis(10));
        };
        // Wait for setsid to take effect: the child leads its own group.
        while unsafe { libc::getpgid(grandchild as libc::pid_t) } != grandchild as libc::pid_t {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "setsid did not run"
            );
            sleep(Duration::from_millis(10));
        }
        assert_ne!(
            unsafe { libc::getpgid(grandchild as libc::pid_t) },
            root as libc::pid_t,
            "killing the daemon's group alone would miss it"
        );

        kill_descendants(root, in_(Duration::from_secs(2)));
        signal_tree(root, libc::SIGKILL);
        let _ = daemon.wait();
        let gone = (0..200).any(|_| {
            // Reaped by init (or by sh before it died): gone, or a zombie
            // that no longer runs.
            let state = std::fs::read_to_string(format!("/proc/{grandchild}/stat"))
                .ok()
                .and_then(|stat| {
                    let rest = &stat[stat.rfind(')')? + 1..];
                    rest.split_whitespace().next().map(str::to_owned)
                });
            if matches!(state.as_deref(), None | Some("Z") | Some("X")) {
                return true;
            }
            sleep(Duration::from_millis(10));
            false
        });
        assert!(gone, "the grandchild outlived the forced stop");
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

    #[cfg(unix)]
    #[test]
    fn a_bounded_command_returns_its_output() {
        let mut echo = std::process::Command::new("echo");
        echo.arg("token");
        assert_eq!(
            output_bounded(echo, in_(Duration::from_secs(5))).as_deref(),
            Some(&b"token\n"[..])
        );
        assert_eq!(
            output_bounded(
                std::process::Command::new("false"),
                in_(Duration::from_secs(5))
            ),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_stuck_command_is_killed_for_its_output_at_the_deadline() {
        let mut sleep = std::process::Command::new("sleep");
        sleep.arg("30");
        let started = Instant::now();
        assert_eq!(output_bounded(sleep, in_(Duration::from_millis(100))), None);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// A scripted platform for [`stop_for_update`].
    #[derive(Default)]
    struct FakeUpdateStop {
        own: Option<StopOutcome>,
        /// A sidecar launch that did not settle by the deadline.
        launch_in_flight: bool,
        /// One answer per `find_bundled` call, in order.
        listings: Vec<Result<Vec<u32>, String>>,
        survivors: Vec<u32>,
        /// One answer per lock probe, in order; the last one repeats.
        locks: Vec<BinaryLock>,
        /// A listener on the port that never goes away (another daemon).
        foreign_port: bool,
        stopped: Vec<u32>,
        steps: Vec<&'static str>,
        port_probes: Cell<u32>,
    }

    impl UpdateStop for FakeUpdateStop {
        fn stop_own(&mut self, _deadline: Instant) -> Result<Option<StopReport>, UpdateStopError> {
            self.steps.push("stop-own");
            if self.launch_in_flight {
                return Err(UpdateStopError::LaunchInFlight);
            }
            Ok(self.own.map(|outcome| StopReport {
                outcome,
                port_released: true,
            }))
        }

        fn find_bundled(&mut self, _deadline: Instant) -> Result<Vec<u32>, String> {
            self.steps.push("find");
            if self.listings.is_empty() {
                Ok(Vec::new())
            } else {
                self.listings.remove(0)
            }
        }

        fn stop_bundled(&mut self, pid: u32, _deadline: Instant) -> StopOutcome {
            self.steps.push("stop-bundled");
            self.stopped.push(pid);
            if self.survivors.contains(&pid) {
                StopOutcome::StillRunning
            } else {
                StopOutcome::Graceful
            }
        }

        fn binary_lock(&mut self) -> BinaryLock {
            self.steps.push("in-use");
            match self.locks.len() {
                0 => BinaryLock::Free,
                1 => self.locks[0],
                _ => self.locks.remove(0),
            }
        }

        fn port_answers(&self) -> bool {
            self.port_probes.set(self.port_probes.get() + 1);
            self.foreign_port
        }
    }

    fn soon() -> Instant {
        in_(Duration::from_secs(1))
    }

    #[test]
    fn a_sidecar_whose_kill_failed_blocks_the_install() {
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::StillRunning),
            ..Default::default()
        };
        assert_eq!(
            stop_for_update(&mut ops, soon(), FAST),
            Err(UpdateStopError::SidecarSurvived)
        );
        assert_eq!(ops.steps, ["stop-own"]);
    }

    #[test]
    fn a_sidecar_launch_still_starting_blocks_the_install() {
        let mut ops = FakeUpdateStop {
            launch_in_flight: true,
            ..Default::default()
        };
        assert_eq!(
            stop_for_update(&mut ops, soon(), FAST),
            Err(UpdateStopError::LaunchInFlight)
        );
        assert_eq!(ops.steps, ["stop-own"], "nothing is installed on it");
    }

    #[test]
    fn a_sidecar_that_only_looked_stopped_is_swept_too() {
        // The old sweep skipped the sidecar's pid even when its kill failed.
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Forced),
            listings: vec![Ok(vec![7]), Ok(Vec::new())],
            ..Default::default()
        };
        let stopped = stop_for_update(&mut ops, soon(), FAST).unwrap();
        assert_eq!(ops.stopped, [7]);
        assert_eq!(stopped.leftovers, [7]);
        assert_eq!(
            ops.steps,
            ["stop-own", "find", "stop-bundled", "find", "in-use"]
        );
    }

    #[test]
    fn a_leftover_is_stopped_and_then_verified_gone() {
        let mut ops = FakeUpdateStop {
            listings: vec![Ok(vec![41, 42]), Ok(Vec::new())],
            ..Default::default()
        };
        let stopped = stop_for_update(&mut ops, soon(), FAST).unwrap();
        assert_eq!(stopped.own, None);
        assert_eq!(stopped.leftovers, [41, 42]);
    }

    #[test]
    fn a_leftover_that_survives_blocks_the_install() {
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            listings: vec![Ok(vec![42])],
            survivors: vec![42],
            ..Default::default()
        };
        assert_eq!(
            stop_for_update(&mut ops, soon(), FAST),
            Err(UpdateStopError::BundledSurvived(42))
        );
    }

    #[test]
    fn a_process_listing_that_timed_out_is_retryable_not_ignored() {
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            listings: vec![Err("the process list did not answer in time".to_owned())],
            ..Default::default()
        };
        assert!(matches!(
            stop_for_update(&mut ops, soon(), FAST),
            Err(UpdateStopError::Unverified(_))
        ));
    }

    #[test]
    fn a_daemon_that_started_during_the_stop_is_caught_by_the_check() {
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            listings: vec![Ok(Vec::new()), Ok(vec![99])],
            ..Default::default()
        };
        assert_eq!(
            stop_for_update(&mut ops, soon(), FAST),
            Err(UpdateStopError::BundledSurvived(99))
        );
    }

    #[test]
    fn a_binary_still_locked_at_the_deadline_blocks_the_install() {
        let mut locked = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            locks: vec![BinaryLock::InUse],
            ..Default::default()
        };
        let started = Instant::now();
        assert_eq!(
            stop_for_update(&mut locked, in_(Duration::from_millis(50)), FAST),
            Err(UpdateStopError::BinaryInUse)
        );
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(
            locked
                .steps
                .iter()
                .filter(|step| **step == "in-use")
                .count()
                > 1,
            "an in-use answer is polled, not taken at once"
        );
    }

    #[test]
    fn a_lock_that_lets_go_in_time_allows_the_install() {
        // The image unmaps a moment after the exit, or a scan lets go.
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            locks: vec![BinaryLock::InUse, BinaryLock::InUse, BinaryLock::Free],
            ..Default::default()
        };
        let stopped = stop_for_update(&mut ops, soon(), FAST).unwrap();
        assert!(!stopped.lock_unverified);
    }

    #[test]
    fn a_lock_that_cannot_be_probed_proceeds_and_says_so() {
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            locks: vec![BinaryLock::Unknown],
            ..Default::default()
        };
        let stopped = stop_for_update(&mut ops, soon(), FAST).unwrap();
        assert!(stopped.lock_unverified, "not mistaken for a free binary");
    }

    #[test]
    fn another_daemon_on_the_port_does_not_use_up_the_process_checks() {
        // Our sidecar exited and a separately installed daemon took the
        // port. The process checks still run, the port gets only what is
        // left, and the foreign listener does not block the install.
        let mut ops = FakeUpdateStop {
            own: Some(StopOutcome::Graceful),
            listings: vec![Ok(Vec::new()), Ok(Vec::new())],
            foreign_port: true,
            ..Default::default()
        };
        let started = Instant::now();
        let stopped = stop_for_update(&mut ops, in_(Duration::from_millis(60)), FAST).unwrap();
        assert!(!stopped.port_released);
        assert_eq!(ops.steps, ["stop-own", "find", "find", "in-use"]);
        assert!(ops.port_probes.get() >= 1, "the port is still reported");
        assert!(started.elapsed() < Duration::from_millis(500));
    }
}
