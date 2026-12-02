//! Shell detection for the terminal picker (ADR-063).
//!
//! The daemon reports the shells installed on its host so a client can open a
//! terminal in one of them. The host default (what `TerminalOpen` spawns when
//! `shell` is `None`) comes first with `default` set; every other shell
//! follows once, deduplicated by executable and by display name.
//!
//! Detection is split into pure functions that take their inputs (file
//! contents, environment values, an `exists` predicate) so both the Unix and
//! the Windows rules are unit tested on any platform. Only [`detect`] and its
//! `cfg` helpers touch the real system, and they never block the runtime.

use std::collections::HashSet;

use h4rn_protocol::TerminalShell;

/// A shell the host could run, before the default is chosen and duplicates
/// are dropped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    /// Display name.
    pub name: String,
    /// Executable path.
    pub path: String,
    /// Arguments for the executable.
    pub args: Vec<String>,
}

impl Candidate {
    fn new(name: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            path: path.into(),
            args: Vec::new(),
        }
    }

    fn with_args(mut self, args: &[&str]) -> Self {
        self.args = args.iter().map(|arg| (*arg).to_owned()).collect();
        self
    }
}

/// Shells offered when they are on `PATH` but missing from `/etc/shells`.
const UNIX_PATH_SHELLS: [&str; 4] = ["fish", "nu", "pwsh", "xonsh"];

/// `/etc/shells` entries that are not a plain interactive shell: login
/// refusers, the restricted bash, git's command-only shell, and terminal
/// multiplexers that Debian registers there.
const NOT_SHELLS: [&str; 6] = ["nologin", "false", "rbash", "git-shell", "tmux", "screen"];

/// The short name of a shell executable: its file name without a trailing
/// `.exe`, for both `/` and `\` separated paths.
pub fn shell_name(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let lower = base.to_ascii_lowercase();
    let name = if lower.ends_with(".exe") && base.len() > 4 {
        &base[..base.len() - 4]
    } else {
        base
    };
    if name.is_empty() {
        path.trim().to_owned()
    } else {
        name.to_owned()
    }
}

/// A stable id for a display name: lowercase ASCII words joined by `-`.
pub fn slug(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for character in name.chars() {
        if character.is_ascii_alphanumeric() {
            out.push(character.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "shell".to_owned()
    } else {
        out
    }
}

/// Paths listed in an `/etc/shells` file, in order, without comments, blank
/// lines, relative entries or the [`NOT_SHELLS`] entries.
pub fn parse_etc_shells(contents: &str) -> Vec<String> {
    contents
        .lines()
        .map(|line| line.split('#').next().unwrap_or("").trim())
        .filter(|line| line.starts_with('/'))
        .filter(|line| !NOT_SHELLS.contains(&shell_name(line).as_str()))
        .map(ToOwned::to_owned)
        .collect()
}

/// Unix candidates: `/etc/shells` entries that exist, then the extra shells
/// found on `PATH`. Each is named after its executable.
pub fn unix_candidates(
    etc_shells: &str,
    exists: impl Fn(&str) -> bool,
    on_path: impl Fn(&str) -> Option<String>,
) -> Vec<Candidate> {
    let mut candidates: Vec<Candidate> = parse_etc_shells(etc_shells)
        .into_iter()
        .filter(|path| exists(path))
        .map(|path| Candidate::new(shell_name(&path), path))
        .collect();
    for binary in UNIX_PATH_SHELLS {
        if let Some(path) = on_path(binary) {
            candidates.push(Candidate::new(shell_name(&path), path));
        }
    }
    candidates
}

/// The Windows environment values detection reads.
#[derive(Clone, Debug, Default)]
pub struct WindowsEnv {
    /// `%ComSpec%`.
    pub comspec: Option<String>,
    /// `%SystemRoot%`.
    pub system_root: Option<String>,
    /// `%ProgramFiles%`.
    pub program_files: Option<String>,
    /// `pwsh.exe` as found on `PATH`.
    pub pwsh_on_path: Option<String>,
}

/// Where `wsl.exe` lives for `env`, when `%SystemRoot%` is known.
pub fn wsl_path(env: &WindowsEnv) -> Option<String> {
    env.system_root
        .as_deref()
        .map(|root| win_join(root, &["System32", "wsl.exe"]))
}

/// Windows candidates: Command Prompt, Windows PowerShell, PowerShell 7, Git
/// Bash and WSL, each only when its executable exists.
///
/// `wsl_distros` is `Some` with the distro names when `wsl.exe -l -q`
/// succeeded, or `None` when listing failed; a failed listing still offers a
/// plain `WSL` entry if `wsl.exe` exists.
pub fn windows_candidates(
    env: &WindowsEnv,
    exists: impl Fn(&str) -> bool,
    wsl_distros: Option<&[String]>,
) -> Vec<Candidate> {
    let mut candidates = Vec::new();
    let non_empty = |value: &Option<String>| value.clone().filter(|value| !value.trim().is_empty());
    let system_root = non_empty(&env.system_root);
    let program_files = non_empty(&env.program_files);

    let cmd = non_empty(&env.comspec).or_else(|| {
        system_root
            .as_deref()
            .map(|root| win_join(root, &["System32", "cmd.exe"]))
    });
    if let Some(cmd) = cmd.filter(|path| exists(path)) {
        candidates.push(Candidate::new("cmd", cmd));
    }

    if let Some(root) = system_root.as_deref() {
        let powershell = win_join(
            root,
            &["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
        );
        if exists(&powershell) {
            candidates.push(Candidate::new("PowerShell", powershell));
        }
    }

    let pwsh = non_empty(&env.pwsh_on_path).or_else(|| {
        program_files
            .as_deref()
            .map(|dir| win_join(dir, &["PowerShell", "7", "pwsh.exe"]))
            .filter(|path| exists(path))
    });
    if let Some(pwsh) = pwsh {
        candidates.push(Candidate::new("PowerShell 7", pwsh));
    }

    if let Some(dir) = program_files.as_deref() {
        let bash = win_join(dir, &["Git", "bin", "bash.exe"]);
        if exists(&bash) {
            candidates.push(Candidate::new("Git Bash", bash).with_args(&["--login", "-i"]));
        }
    }

    if let Some(wsl) = wsl_path(env).filter(|path| exists(path)) {
        match wsl_distros {
            Some(distros) => {
                for distro in distros {
                    candidates.push(
                        Candidate::new(format!("{distro} (WSL)"), wsl.clone())
                            .with_args(&["-d", distro.as_str()]),
                    );
                }
            }
            None => candidates.push(Candidate::new("WSL", wsl)),
        }
    }
    candidates
}

/// Distro names from `wsl.exe -l -q` output.
///
/// `wsl.exe` writes UTF-16LE (with or without a BOM) unless `WSL_UTF8` is
/// set, in which case it writes UTF-8; both are accepted. Blank lines, NULs
/// and Docker Desktop's internal distros are dropped.
pub fn decode_wsl_list(bytes: &[u8]) -> Vec<String> {
    let text = if looks_like_utf16(bytes) {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.split(['\r', '\n'])
        .map(|line| line.replace(['\u{feff}', '\0'], "").trim().to_owned())
        .filter(|line| !line.is_empty())
        .filter(|line| !line.starts_with("docker-desktop"))
        .collect()
}

fn looks_like_utf16(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xff, 0xfe]) || bytes.iter().skip(1).step_by(2).any(|byte| *byte == 0)
}

/// Joins Windows path segments onto `root` with `\`.
fn win_join(root: &str, segments: &[&str]) -> String {
    let mut path = root.trim_end_matches(['\\', '/']).to_owned();
    for segment in segments {
        path.push('\\');
        path.push_str(segment);
    }
    path
}

/// A case-insensitive key for a Windows path, so `C:\WINDOWS\system32` and
/// `c:/Windows/System32` compare equal.
pub fn windows_path_key(path: &str) -> String {
    path.replace('/', "\\").to_lowercase()
}

/// Puts the default first and drops duplicates.
///
/// The default entry keeps `default_path` (what `TerminalOpen` spawns with no
/// `shell`) and no arguments. When an argument-less candidate is the same
/// executable (by `canonical` path, or by name when the default is a bare
/// command like `pwsh`) the default borrows its display name. Later entries
/// are dropped when their executable and arguments, or their name, were
/// already offered.
pub fn finish(
    default_path: &str,
    candidates: Vec<Candidate>,
    canonical: impl Fn(&str) -> String,
) -> Vec<TerminalShell> {
    let default_key = canonical(default_path);
    let bare = !default_path.contains(['/', '\\']);
    let default_name = shell_name(default_path);
    let matched = candidates.iter().find(|candidate| {
        candidate.args.is_empty()
            && (canonical(&candidate.path) == default_key
                || (bare && shell_name(&candidate.path).eq_ignore_ascii_case(&default_name)))
    });
    let mut ordered = vec![Candidate {
        name: matched.map_or(default_name, |candidate| candidate.name.clone()),
        path: default_path.to_owned(),
        args: Vec::new(),
    }];
    let matched_key = matched.map(|candidate| canonical(&candidate.path));
    ordered.extend(candidates);

    let mut seen_targets = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut seen_ids = HashSet::new();
    let mut shells = Vec::new();
    for (index, candidate) in ordered.into_iter().enumerate() {
        let key = canonical(&candidate.path);
        let target = (key.clone(), candidate.args.clone());
        let name_key = candidate.name.to_lowercase();
        let is_default_twin =
            index > 0 && candidate.args.is_empty() && matched_key.as_deref() == Some(key.as_str());
        if is_default_twin || !seen_targets.insert(target) || !seen_names.insert(name_key) {
            continue;
        }
        let base = slug(&candidate.name);
        let mut id = base.clone();
        let mut suffix = 2;
        while !seen_ids.insert(id.clone()) {
            id = format!("{base}-{suffix}");
            suffix += 1;
        }
        shells.push(TerminalShell {
            id,
            name: candidate.name,
            path: candidate.path,
            args: candidate.args,
            default: index == 0,
        });
    }
    shells
}

/// Shells installed on this host, default first.
pub async fn detect() -> Vec<TerminalShell> {
    let default = super::default_shell();
    #[cfg(windows)]
    let wsl = windows::list_wsl_distros().await;
    let fallback = default.clone();
    let detected = tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        {
            windows::detect_blocking(&default, wsl)
        }
        #[cfg(not(windows))]
        {
            unix::detect_blocking(&default)
        }
    })
    .await;
    detected.unwrap_or_else(|_| finish(&fallback, Vec::new(), ToOwned::to_owned))
}

#[cfg(not(windows))]
mod unix {
    use std::path::Path;

    use super::{finish, unix_candidates};
    use h4rn_protocol::TerminalShell;

    pub(super) fn detect_blocking(default: &str) -> Vec<TerminalShell> {
        let etc_shells = std::fs::read_to_string("/etc/shells").unwrap_or_default();
        let candidates = unix_candidates(&etc_shells, is_executable, |binary| {
            crate::doctor::find_in_path(binary).map(|path| path.to_string_lossy().into_owned())
        });
        finish(default, candidates, |path| {
            std::fs::canonicalize(path)
                .map(|resolved| resolved.to_string_lossy().into_owned())
                .unwrap_or_else(|_| path.to_owned())
        })
    }

    fn is_executable(path: &str) -> bool {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(Path::new(path))
            .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
}

#[cfg(windows)]
mod windows {
    use std::path::Path;
    use std::process::Stdio;
    use std::time::Duration;

    use super::{WindowsEnv, decode_wsl_list, finish, windows_candidates, windows_path_key};
    use h4rn_protocol::TerminalShell;

    /// How long `wsl.exe -l -q` may take before the entry falls back to a
    /// plain `WSL` item; a cold WSL VM can be slow to answer.
    const WSL_LIST_TIMEOUT: Duration = Duration::from_secs(2);

    /// Keeps `wsl.exe` from flashing a console window.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn env() -> WindowsEnv {
        let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        WindowsEnv {
            comspec: var("ComSpec"),
            system_root: var("SystemRoot"),
            program_files: var("ProgramFiles"),
            pwsh_on_path: crate::doctor::find_in_path("pwsh")
                .map(|path| path.to_string_lossy().into_owned()),
        }
    }

    /// Distro names, or `None` when `wsl.exe` is missing, fails or is slow.
    pub(super) async fn list_wsl_distros() -> Option<Vec<String>> {
        let wsl = super::wsl_path(&env())?;
        if !Path::new(&wsl).is_file() {
            return None;
        }
        let mut command = tokio::process::Command::new(&wsl);
        command
            .args(["-l", "-q"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .creation_flags(CREATE_NO_WINDOW);
        let output = tokio::time::timeout(WSL_LIST_TIMEOUT, command.output())
            .await
            .ok()?
            .ok()?;
        output
            .status
            .success()
            .then(|| decode_wsl_list(&output.stdout))
    }

    pub(super) fn detect_blocking(default: &str, wsl: Option<Vec<String>>) -> Vec<TerminalShell> {
        let candidates =
            windows_candidates(&env(), |path| Path::new(path).is_file(), wsl.as_deref());
        finish(default, candidates, windows_path_key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(shells: &[TerminalShell]) -> Vec<&str> {
        shells.iter().map(|shell| shell.name.as_str()).collect()
    }

    #[test]
    fn shell_name_handles_both_separators_and_exe() {
        assert_eq!(shell_name("/bin/zsh"), "zsh");
        assert_eq!(shell_name(r"C:\WINDOWS\system32\cmd.exe"), "cmd");
        assert_eq!(shell_name("pwsh.EXE"), "pwsh");
        assert_eq!(shell_name("/usr/local/bin/fish"), "fish");
        assert_eq!(shell_name("bash"), "bash");
    }

    #[test]
    fn slug_is_stable_and_ascii() {
        assert_eq!(slug("Ubuntu-22.04 (WSL)"), "ubuntu-22-04-wsl");
        assert_eq!(slug("PowerShell 7"), "powershell-7");
        assert_eq!(slug("zsh"), "zsh");
        assert_eq!(slug("()"), "shell");
    }

    #[test]
    fn etc_shells_skips_comments_blanks_and_placeholders() {
        let contents = "# /etc/shells: valid login shells\n\n/bin/sh\n/bin/bash  # trailing\n\
                        /usr/bin/bash\n/usr/sbin/nologin\n/bin/false\nrelative/zsh\n  /bin/zsh\n\
                        /bin/rbash\n/usr/bin/tmux\n/usr/bin/screen\n/usr/bin/git-shell\n";
        assert_eq!(
            parse_etc_shells(contents),
            vec!["/bin/sh", "/bin/bash", "/usr/bin/bash", "/bin/zsh"]
        );
    }

    #[test]
    fn unix_candidates_skip_missing_and_add_path_shells() {
        let contents = "/bin/sh\n/bin/bash\n/bin/tcsh\n";
        let candidates = unix_candidates(
            contents,
            |path| path != "/bin/tcsh",
            |binary| (binary == "fish").then(|| "/usr/local/bin/fish".to_owned()),
        );
        let paths: Vec<&str> = candidates.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, vec!["/bin/sh", "/bin/bash", "/usr/local/bin/fish"]);
        assert_eq!(candidates[2].name, "fish");
    }

    #[test]
    fn unix_default_comes_first_and_duplicates_collapse() {
        let contents = "/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/zsh\n/usr/bin/zsh\n";
        let candidates = unix_candidates(contents, |_| true, |_| None);
        // Merged /usr: /bin is a link to /usr/bin.
        let canonical = |path: &str| {
            path.replacen("/bin/", "/usr/bin/", 1)
                .replace("/usr/usr/", "/usr/")
        };
        let shells = finish("/usr/bin/zsh", candidates, canonical);
        assert_eq!(names(&shells), vec!["zsh", "sh", "bash"]);
        assert!(shells[0].default);
        assert_eq!(shells[0].path, "/usr/bin/zsh");
        assert!(shells[1..].iter().all(|shell| !shell.default));
        // Same name, different real file: still shown once.
        let shells = finish(
            "/bin/bash",
            vec![Candidate::new("bash", "/opt/homebrew/bin/bash")],
            ToOwned::to_owned,
        );
        assert_eq!(names(&shells), vec!["bash"]);
        assert_eq!(shells[0].path, "/bin/bash");
    }

    #[test]
    fn default_not_in_candidates_is_still_offered() {
        let shells = finish(
            "/opt/shells/elvish",
            vec![Candidate::new("sh", "/bin/sh")],
            ToOwned::to_owned,
        );
        assert_eq!(names(&shells), vec!["elvish", "sh"]);
        assert_eq!(shells[0].id, "elvish");
        assert!(shells[0].default);
    }

    fn windows_env() -> WindowsEnv {
        WindowsEnv {
            comspec: Some(r"C:\WINDOWS\system32\cmd.exe".into()),
            system_root: Some(r"C:\WINDOWS".into()),
            program_files: Some(r"C:\Program Files".into()),
            pwsh_on_path: None,
        }
    }

    #[test]
    fn windows_offers_every_installed_shell() {
        let installed = [
            r"C:\WINDOWS\system32\cmd.exe",
            r"C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe",
            r"C:\Program Files\PowerShell\7\pwsh.exe",
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\WINDOWS\System32\wsl.exe",
        ];
        let distros = vec!["Ubuntu".to_owned(), "Debian".to_owned()];
        let candidates = windows_candidates(
            &windows_env(),
            |path| installed.contains(&path),
            Some(&distros),
        );
        let shells = finish(r"C:\WINDOWS\system32\cmd.exe", candidates, windows_path_key);
        assert_eq!(
            names(&shells),
            vec![
                "cmd",
                "PowerShell",
                "PowerShell 7",
                "Git Bash",
                "Ubuntu (WSL)",
                "Debian (WSL)"
            ]
        );
        assert!(shells[0].default);
        assert_eq!(shells[3].args, vec!["--login", "-i"]);
        assert_eq!(shells[4].path, r"C:\WINDOWS\System32\wsl.exe");
        assert_eq!(shells[4].args, vec!["-d", "Ubuntu"]);
        assert_eq!(shells[4].id, "ubuntu-wsl");
    }

    #[test]
    fn windows_skips_missing_shells_and_falls_back_to_plain_wsl() {
        let installed = [
            r"C:\WINDOWS\system32\cmd.exe",
            r"C:\WINDOWS\System32\wsl.exe",
        ];
        let candidates = windows_candidates(&windows_env(), |path| installed.contains(&path), None);
        let shells = finish(r"C:\WINDOWS\system32\cmd.exe", candidates, windows_path_key);
        assert_eq!(names(&shells), vec!["cmd", "WSL"]);
        assert!(shells[1].args.is_empty());

        // Listing worked but no distro is installed: no WSL entry.
        let candidates =
            windows_candidates(&windows_env(), |path| installed.contains(&path), Some(&[]));
        assert_eq!(candidates.len(), 1);
    }

    #[test]
    fn windows_prefers_pwsh_on_path_and_matches_a_bare_default() {
        let env = WindowsEnv {
            comspec: None,
            system_root: None,
            program_files: Some(r"C:\Program Files".into()),
            pwsh_on_path: Some(r"C:\Tools\pwsh.exe".into()),
        };
        let candidates = windows_candidates(&env, |_| true, None);
        // The daemon's fallback default is the bare command `pwsh`.
        let shells = finish("pwsh", candidates, windows_path_key);
        assert_eq!(names(&shells), vec!["PowerShell 7", "Git Bash"]);
        assert_eq!(shells[0].path, "pwsh");
        assert!(shells[0].default);
    }

    #[test]
    fn windows_paths_compare_case_insensitively() {
        let candidates = vec![Candidate::new("cmd", r"c:/windows/System32/CMD.EXE")];
        let shells = finish(r"C:\WINDOWS\system32\cmd.exe", candidates, windows_path_key);
        assert_eq!(shells.len(), 1);
        assert_eq!(shells[0].path, r"C:\WINDOWS\system32\cmd.exe");
    }

    fn utf16(text: &str, bom: bool) -> Vec<u8> {
        let mut bytes = if bom { vec![0xff, 0xfe] } else { Vec::new() };
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn wsl_list_decodes_utf16_with_and_without_bom() {
        let output = "Ubuntu-22.04\r\n\r\ndocker-desktop\r\nDebian\r\n\0";
        assert_eq!(
            decode_wsl_list(&utf16(output, true)),
            vec!["Ubuntu-22.04", "Debian"]
        );
        assert_eq!(
            decode_wsl_list(&utf16(output, false)),
            vec!["Ubuntu-22.04", "Debian"]
        );
    }

    #[test]
    fn wsl_list_accepts_utf8_and_empty_output() {
        assert_eq!(decode_wsl_list(b"Ubuntu\nArch\n"), vec!["Ubuntu", "Arch"]);
        assert!(decode_wsl_list(&[]).is_empty());
        assert!(decode_wsl_list(&utf16("\r\n", true)).is_empty());
    }
}
