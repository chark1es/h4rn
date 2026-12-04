/**
 * The draft slot a chat's text is saved under. A chat has no folder until the
 * daemon makes one, so its unsent text lives in this one slot per host.
 */
export const CHAT_DRAFT_SLOT = "::chat";

const ORIGIN_KEY = "rein.newThread.startFromOrigin";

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

const HOME_KEY = "rein.newThread.homeTarget";

/**
 * Where the start screen's draft opens: the project (by folder) or the chat
 * this device last drafted in, like T3 Code's home draft. `null` when nothing
 * was saved; the screen then opens a chat.
 */
export type HomeTarget = { chat: true } | { workspace: string; host?: string };

export function readHomeTarget(): HomeTarget | null {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(HOME_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return null;
    if ((parsed as { chat?: unknown }).chat === true) return { chat: true };
    const { workspace, host } = parsed as { workspace?: unknown; host?: unknown };
    if (typeof workspace !== "string" || workspace === "") return null;
    return typeof host === "string" ? { workspace, host } : { workspace };
  } catch {
    return null;
  }
}

export function writeHomeTarget(target: HomeTarget): void {
  try {
    window.localStorage.setItem(HOME_KEY, JSON.stringify(target));
  } catch {
    // Non-fatal: the start screen falls back to a chat.
  }
}
