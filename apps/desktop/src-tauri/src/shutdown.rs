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

use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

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

/// A daemon this shell did not spawn, known only by its pid.
///
/// Used for a bundled `h4rnd` left running by an earlier launch (for example
/// one that crashed, or an update that failed before this fix): on Windows the
/// installer cannot replace the binary while it runs.
pub struct PidTarget {
    pid: u32,
}

impl PidTarget {
    pub fn new(pid: u32) -> Self {
        Self { pid }
    }
}

#[cfg(unix)]
impl StopTarget for PidTarget {
    fn request_stop(&mut self) -> bool {
        signal_tree(self.pid, libc::SIGTERM);
        true
    }

    fn has_exited(&self) -> bool {
        !pid_alive(self.pid)
    }

    fn force_stop(&mut self) {
        signal_tree(self.pid, libc::SIGKILL);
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
        !windows_pid_alive(self.pid)
    }

    fn force_stop(&mut self) {
        // `/T` takes the harness processes it started with it.
        let _ = hidden_command("taskkill")
            .args(["/PID", &self.pid.to_string(), "/T", "/F"])
            .output();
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
fn windows_pid_alive(pid: u32) -> bool {
    let filter = format!("PID eq {pid}");
    hidden_command("tasklist")
        .args(["/FI", &filter, "/FO", "CSV", "/NH"])
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\"")))
        .unwrap_or(false)
}

#[cfg(windows)]
fn hidden_command(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = std::process::Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// The bundled sidecar's path for this install: next to the shell binary,
/// where `tauri-plugin-shell` resolves `sidecar("h4rnd")`.
pub fn bundled_sidecar_path() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let name = if cfg!(windows) { "h4rnd.exe" } else { "h4rnd" };
    Some(exe.parent()?.join(name))
}

/// Pids of running processes started from exactly `binary`, except `skip`.
pub fn processes_running(binary: &Path, skip: Option<u32>) -> Vec<u32> {
    let pids = list_processes(binary);
    pids.into_iter().filter(|pid| Some(*pid) != skip).collect()
}

#[cfg(unix)]
fn list_processes(binary: &Path) -> Vec<u32> {
    let Ok(output) = std::process::Command::new("ps")
        .args(["-axo", "pid=,args="])
        .output()
    else {
        return Vec::new();
    };
    parse_ps(&String::from_utf8_lossy(&output.stdout), binary)
}

#[cfg(windows)]
fn list_processes(binary: &Path) -> Vec<u32> {
    let script = "Get-CimInstance Win32_Process -Filter \"Name='h4rnd.exe'\" | \
                  ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)\" }";
    let Ok(output) = hidden_command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .output()
    else {
        return Vec::new();
    };
    parse_cim(&String::from_utf8_lossy(&output.stdout), binary)
}

#[cfg(not(any(unix, windows)))]
fn list_processes(_binary: &Path) -> Vec<u32> {
    Vec::new()
}

/// Parses `ps -axo pid=,args=` and keeps lines whose command is `binary`.
#[cfg_attr(not(unix), allow(dead_code))]
fn parse_ps(listing: &str, binary: &Path) -> Vec<u32> {
    let binary = binary.to_string_lossy();
    listing
        .lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let (pid, args) = line.split_once(char::is_whitespace)?;
            let args = args.trim_start();
            let rest = args.strip_prefix(binary.as_ref())?;
            if !(rest.is_empty() || rest.starts_with(' ')) {
                return None;
            }
            pid.parse().ok()
        })
        .collect()
}

/// Parses `<pid>\t<ExecutablePath>` lines and keeps those that are `binary`.
/// Windows paths compare case-insensitively.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_cim(listing: &str, binary: &Path) -> Vec<u32> {
    let binary = binary.to_string_lossy().to_lowercase();
    listing
        .lines()
        .filter_map(|line| {
            let (pid, path) = line.trim().split_once('\t')?;
            (path.trim().to_lowercase() == binary)
                .then(|| pid.trim().parse().ok())
                .flatten()
        })
        .collect()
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

    #[test]
    fn ps_listing_matches_only_the_bundled_binary() {
        let listing = "  101 /opt/h4rn/h4rnd serve\n\
                       202 /opt/h4rn/h4rnd-old serve\n\
                       303 /usr/local/bin/h4rnd serve\n\
                       404 /opt/h4rn/h4rnd\n\
                       505 vim /opt/h4rn/h4rnd\n";
        assert_eq!(
            parse_ps(listing, Path::new("/opt/h4rn/h4rnd")),
            vec![101, 404]
        );
    }

    #[test]
    fn cim_listing_matches_case_insensitively() {
        let listing = "11\tC:\\Program Files\\h4rn\\h4rnd.exe\r\n\
                       22\tC:\\Users\\me\\.cargo\\bin\\h4rnd.exe\r\n\
                       33\t\r\n";
        assert_eq!(
            parse_cim(listing, Path::new("c:\\program files\\H4RN\\h4rnd.exe")),
            vec![11]
        );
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
        let mut target = PidTarget::new(pid);
        let report = stop_and_wait(&mut target, &|| false, Duration::from_secs(3), FAST);
        assert_eq!(report.outcome, StopOutcome::Graceful);
        assert!(reaper.join().unwrap().is_ok());
    }

    #[test]
    fn processes_running_skips_the_given_pid() {
        // No process runs from this made-up path, so nothing is found.
        assert!(processes_running(Path::new("/nonexistent/h4rnd"), Some(1)).is_empty());
    }
}
