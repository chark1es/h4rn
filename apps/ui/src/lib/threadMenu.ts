/**
 * Which lifecycle actions a thread's menu offers, as T3 Code's
 * `threadActionMenu.logic.ts` decides them: Pin or Unpin, Settle or
 * Un-settle, Snooze or Wake, and Auto-settle behavior with the current choice
 * checked. The row menu, its hover action, the thread header and the command
 * palette all read this, so they never disagree.
 */
import type { ThreadSummary } from "@/gen";
import { isSettled, isSnoozed } from "@/lib/inbox";
import { canSnooze } from "@/lib/snooze";

export type ThreadMenuModel = {
  pin: "pin" | "unpin";
  settle: "settle" | "unsettle";
  /** Wake replaces Snooze while the thread is snoozed. */
  snooze: "snooze" | "wake";
  /** Snoozing would be refused right now (a guest message, a queued turn). */
  snoozeDisabled: boolean;
  /**
   * The per-thread auto-settle choice, or `null` when the daemon is older
   * than ADR-056 and cannot store one.
   */
  autoSettle: "follow" | "never" | null;
  /** Guest sharing is offered on threads that are not settled. */
  share: boolean;
  /** The one action the row offers on hover, by section (T3's row action). */
  rowAction: "settle" | "unsettle" | "wake";
};

export function threadMenuModel(
  thread: ThreadSummary,
  options: { now: number; lifecycle: boolean },
): ThreadMenuModel {
  const settled = isSettled(thread);
  const snoozed = isSnoozed(thread, options.now);
  return {
    pin: thread.pinned ? "unpin" : "pin",
    settle: settled ? "unsettle" : "settle",
    snooze: snoozed ? "wake" : "snooze",
    snoozeDisabled: !snoozed && !canSnooze(thread),
    autoSettle: options.lifecycle ? (thread.auto_settle_disabled_at ? "never" : "follow") : null,
    share: !settled,
    rowAction: snoozed ? "wake" : settled ? "unsettle" : "settle",
  };
}
