/**
 * The draft slot a chat's text is saved under. A chat has no folder until the
 * daemon makes one, so its unsent text lives in this one slot per host.
 */
export const CHAT_DRAFT_SLOT = "::chat";

const ORIGIN_KEY = "h4rn.newThread.startFromOrigin";

/**
 * Whether a new worktree starts from the remote's default branch, as this
 * device last chose. On by default: a new worktree is usually independent
 * work, which belongs on what is published now (T3 Code's
 * `newWorktreesStartFromOrigin`).
 */
export function readStartFromOrigin(): boolean {
  try {
    return window.localStorage.getItem(ORIGIN_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeStartFromOrigin(value: boolean): void {
  try {
    window.localStorage.setItem(ORIGIN_KEY, value ? "true" : "false");
  } catch {
    // Non-fatal: the choice still applies to this draft.
  }
}
