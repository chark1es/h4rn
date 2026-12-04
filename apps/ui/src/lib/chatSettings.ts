import { useSyncExternalStore } from "react";

/**
 * How a message sent while the agent is working is delivered.
 *
 * This is a setting per client (it lives on this device), not a daemon
 * preference: two people watching the same thread may want different defaults.
 */
export type FollowUpBehavior = "queue" | "steer";

const FOLLOW_UP_KEY = "rein.chat.followUp";
const MULTILINE_KEY = "rein.chat.multilineEnter";
const TOOL_CALLS_KEY = "rein.chat.showToolCalls";

function readFollowUp(): FollowUpBehavior {
  try {
    return window.localStorage.getItem(FOLLOW_UP_KEY) === "steer" ? "steer" : "queue";
  } catch {
    return "queue";
  }
}

function readMultiline(): boolean {
  try {
    return window.localStorage.getItem(MULTILINE_KEY) === "true";
  } catch {
    return false;
  }
}

function readShowToolCalls(): boolean {
  try {
    return window.localStorage.getItem(TOOL_CALLS_KEY) !== "false";
  } catch {
    return true;
  }
}

let followUp: FollowUpBehavior = typeof window === "undefined" ? "queue" : readFollowUp();
let multiline: boolean = typeof window === "undefined" ? false : readMultiline();
let showToolCalls: boolean = typeof window === "undefined" ? true : readShowToolCalls();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function followUpBehavior(): FollowUpBehavior {
  return followUp;
}

export function setFollowUpBehavior(next: FollowUpBehavior): void {
  followUp = next;
  try {
    window.localStorage.setItem(FOLLOW_UP_KEY, next);
  } catch {
    // Non-fatal: the choice still applies for this session.
  }
  notify();
}

export function multilineEnter(): boolean {
  return multiline;
}

export function setMultilineEnter(next: boolean): void {
  multiline = next;
  try {
    window.localStorage.setItem(MULTILINE_KEY, String(next));
  } catch {
    // Non-fatal.
  }
  notify();
}

export function useFollowUpBehavior(): FollowUpBehavior {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => followUp,
    () => "queue",
  );
}

export function useMultilineEnter(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => multiline,
    () => false,
  );
}

/**
 * Whether a turn shows the tools its agent called.
 *
 * Off leaves only what the agent said: the live line still names the tool
 * that is running, and a turn's changes card still lists the files it touched.
 */
export function showsToolCalls(): boolean {
  return showToolCalls;
}

export function setShowToolCalls(next: boolean): void {
  showToolCalls = next;
  try {
    window.localStorage.setItem(TOOL_CALLS_KEY, String(next));
  } catch {
    // Non-fatal.
  }
  notify();
}

export function useShowToolCalls(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => showToolCalls,
    () => true,
  );
}
