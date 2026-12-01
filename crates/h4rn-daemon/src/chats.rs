//! Folders for chats: threads that have no project.
//!
//! An agent always needs a working folder, so a chat gets its own new, empty
//! folder under the daemon's managed chats folder, `~/h4rn/chats/<slug>` by
//! default. The slug comes from the first prompt, so the folder is readable in
//! a file browser. [`chats_root`] is the only place that names the chats
//! folder.

use std::io;
use std::path::{Path, PathBuf};

/// How many numbered folders a slug may try before giving up.
const MAX_SUFFIX: u32 = 1000;

/// The folder chats are created in.
///
/// This is the one place the location is decided: `<managed root>/chats`,
/// where the managed root is `~/h4rn`. When the managed root becomes
/// configurable, point this function at it and every new chat follows.
/// Existing chats keep their folders; a thread records that it is a chat
/// rather than inferring it from this path.
pub fn chats_root() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(root) = test_root::get() {
        return Some(root);
    }
    chats_root_in(dirs::home_dir().as_deref())
}

/// Test-only: points [`chats_root`] at a temporary folder, so no test writes
/// under the real home folder.
#[cfg(test)]
pub(crate) mod test_root {
    use std::path::PathBuf;
    use std::sync::Mutex;

    static ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);

    pub(crate) fn set(root: Option<PathBuf>) {
        *ROOT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = root;
    }

    pub(super) fn get() -> Option<PathBuf> {
        ROOT.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

/// [`chats_root`] for a given home folder; tests pass their own.
pub fn chats_root_in(home: Option<&Path>) -> Option<PathBuf> {
    home.map(|home| home.join("h4rn").join("chats"))
}

/// A short, readable folder name from the first prompt: up to five words,
/// lowercase ASCII letters and digits joined by `-`, at most 40 characters.
/// A prompt with nothing usable is `chat`.
pub fn chat_slug(prompt: &str) -> String {
    let mut slug = String::new();
    for word in prompt.split_whitespace().take(5) {
        let cleaned: String = word
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() {
                    character.to_ascii_lowercase()
                } else {
                    '-'
                }
            })
            .collect();
        for part in cleaned.split('-').filter(|part| !part.is_empty()) {
            if slug.len() + part.len() + 1 > 40 {
                break;
            }
            if !slug.is_empty() {
                slug.push('-');
            }
            slug.push_str(part);
        }
    }
    if slug.is_empty() {
        "chat".to_owned()
    } else {
        slug
    }
}

/// Creates a new, empty folder for a chat under `root` and returns it.
///
/// The folder is made with `create_dir`, which fails when the name is taken,
/// so two chats never share a folder: `fix-login`, then `fix-login-2`, and so
/// on. The root itself is created when missing.
pub fn create_chat_folder(root: &Path, prompt: &str) -> io::Result<PathBuf> {
    std::fs::create_dir_all(root)?;
    let slug = chat_slug(prompt);
    for attempt in 1..=MAX_SUFFIX {
        let name = if attempt == 1 {
            slug.clone()
        } else {
            format!("{slug}-{attempt}")
        };
        let path = root.join(name);
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!(
            "every chat folder name for `{slug}` under {} is taken",
            root.display()
        ),
    ))
}

/// Removes a chat folder this create made if the thread never started.
///
/// Only an empty folder is removed (`remove_dir` refuses anything else), so a
/// file an agent or the person put there is never lost.
pub struct ChatFolderGuard(Option<PathBuf>);

impl ChatFolderGuard {
    /// Guards a folder [`create_chat_folder`] just made.
    pub fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    /// The thread owns the folder now.
    pub fn keep(mut self) {
        self.0 = None;
    }
}

impl Drop for ChatFolderGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_dir(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_chats_folder_is_under_the_managed_root() {
        let home = Path::new("/home/someone");
        assert_eq!(
            chats_root_in(Some(home)),
            Some(PathBuf::from("/home/someone/h4rn/chats"))
        );
        assert_eq!(chats_root_in(None), None);
    }

    #[test]
    fn a_slug_reads_like_the_prompt() {
        assert_eq!(
            chat_slug("Fix the login bug, please!"),
            "fix-the-login-bug-please"
        );
        assert_eq!(chat_slug("  what's   up?  "), "what-s-up");
        assert_eq!(chat_slug("你好"), "chat");
        assert_eq!(chat_slug(""), "chat");
        let long = chat_slug("supercalifragilisticexpialidocious antidisestablishmentarianism x");
        assert!(long.len() <= 40, "{long}");
        assert!(!long.ends_with('-'));
    }

    #[test]
    fn each_chat_gets_its_own_new_folder() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("h4rn").join("chats");
        let first = create_chat_folder(&root, "plan a trip").expect("first");
        let second = create_chat_folder(&root, "plan a trip").expect("second");
        assert_eq!(first, root.join("plan-a-trip"));
        assert_eq!(second, root.join("plan-a-trip-2"));
        assert!(first.is_dir() && second.is_dir());
        assert_eq!(std::fs::read_dir(&first).expect("read").count(), 0);
    }

    #[test]
    fn an_unused_folder_is_removed_but_a_used_one_is_kept() {
        let dir = tempfile::tempdir().expect("tempdir");
        let empty = create_chat_folder(dir.path(), "empty").expect("empty");
        drop(ChatFolderGuard::new(empty.clone()));
        assert!(!empty.exists(), "an unused folder is cleaned up");

        let used = create_chat_folder(dir.path(), "used").expect("used");
        std::fs::write(used.join("notes.md"), "keep me").expect("write");
        drop(ChatFolderGuard::new(used.clone()));
        assert!(used.join("notes.md").is_file(), "files are never removed");

        let kept = create_chat_folder(dir.path(), "kept").expect("kept");
        ChatFolderGuard::new(kept.clone()).keep();
        assert!(kept.is_dir());
    }
}
