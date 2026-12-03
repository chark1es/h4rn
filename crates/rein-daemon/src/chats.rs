//! Folders for chats: threads that have no project.
//!
//! An agent always needs a working folder, so a chat gets its own new, empty
//! folder under the rein-managed folder, `<managed root>/chats/<slug>`
//! (`~/rein/chats/<slug>` by default; the managed root is the "Cloned
//! repositories" folder in Settings, see `ProjectService::managed_root`). The
//! slug comes from the first prompt, so the folder is readable in a file
//! browser. [`chats_root`] is the only place that names the chats folder.

use std::io;
use std::path::{Path, PathBuf};

/// How many numbered folders a slug may try before giving up.
const MAX_SUFFIX: u32 = 1000;

/// Longest chat folder name made from a prompt, before any `-2` suffix.
const MAX_SLUG: usize = 40;

/// The chats folder's name under the managed root.
pub const CHATS_DIR: &str = "chats";

/// The folder chats are created in: `<managed root>/chats`.
///
/// This is the one place the location is decided. Changing the managed root
/// in Settings moves where new chats go; existing chats keep their folders,
/// because a thread records that it is a chat (and where it runs) rather than
/// inferring it from this path. Clones and projects never take this folder
/// (see `ProjectService::chats_root`).
pub fn chats_root(managed_root: &Path) -> PathBuf {
    managed_root.join(CHATS_DIR)
}

/// A short, readable folder name from the first prompt: up to five words,
/// lowercase ASCII letters and digits joined by `-`, at most
/// [`MAX_SLUG`] characters. Words are added while they fit; a first word
/// longer than that is cut to fit rather than dropped. A prompt with nothing
/// usable is `chat`, and a name Windows reserves for a device (`con`, `nul`,
/// `com1`, …) gets `-chat` added.
pub fn chat_slug(prompt: &str) -> String {
    let mut slug = String::new();
    'words: for word in prompt.split_whitespace().take(5) {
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
            // The separator counts only when something comes before it.
            let separator = usize::from(!slug.is_empty());
            let room = MAX_SLUG.saturating_sub(slug.len() + separator);
            if part.len() > room {
                if slug.is_empty() {
                    // ASCII only, so any byte index is a character boundary.
                    slug.push_str(&part[..MAX_SLUG]);
                }
                break 'words;
            }
            if separator == 1 {
                slug.push('-');
            }
            slug.push_str(part);
        }
    }
    if slug.is_empty() {
        "chat".to_owned()
    } else if !crate::projects::windows_safe(&slug) {
        format!("{slug}-chat")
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
        assert_eq!(
            chats_root(Path::new("/home/someone/rein")),
            PathBuf::from("/home/someone/rein/chats")
        );
        assert_eq!(
            chats_root(Path::new("/srv/code")),
            PathBuf::from("/srv/code/chats")
        );
    }

    #[test]
    fn a_slug_is_never_a_windows_device_name() {
        for (prompt, slug) in [
            ("con", "con-chat"),
            ("NUL", "nul-chat"),
            ("aux?", "aux-chat"),
            ("com1", "com1-chat"),
            ("lpt9", "lpt9-chat"),
            ("con job", "con-job"),
            ("com10", "com10"),
        ] {
            assert_eq!(chat_slug(prompt), slug, "{prompt}");
        }
        let root = tempfile::tempdir().unwrap();
        let folder = create_chat_folder(root.path(), "nul").unwrap();
        assert_eq!(folder, root.path().join("nul-chat"));
    }

    #[test]
    fn a_long_first_word_is_cut_to_fit_rather_than_dropped() {
        let exact = "a".repeat(MAX_SLUG);
        assert_eq!(chat_slug(&exact), exact, "a word of exactly the limit fits");
        let long = format!("{}{}", "b".repeat(MAX_SLUG), "c".repeat(20));
        assert_eq!(chat_slug(&long), "b".repeat(MAX_SLUG));
        assert_eq!(chat_slug(&format!("{long} and more")), "b".repeat(MAX_SLUG));
        // A later word that does not fit ends the name; nothing after it is
        // picked up out of order.
        assert_eq!(chat_slug(&format!("fix {long} now")), "fix");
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
        let root = dir.path().join("rein").join("chats");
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
