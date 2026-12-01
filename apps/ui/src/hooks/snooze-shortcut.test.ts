// @vitest-environment jsdom
// The Snooze shortcut (⌘⌥S, `thread.snooze`) and the configured snooze options.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SnoozePresetSetting, ThreadSummary } from "@/gen";

const mocks = vi.hoisted(() => ({
  presets: [] as SnoozePresetSetting[],
  snoozeThread: vi.fn(async () => true),
  wakeThread: vi.fn(async () => true),
  openCustomSnooze: vi.fn(),
}));

vi.mock("@/features/threads/lifecycleSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/threads/lifecycleSettings")>()),
  currentSnoozePresets: () => mocks.presets,
}));

vi.mock("@/features/threads/customSnooze", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/threads/customSnooze")>()),
  openCustomSnooze: mocks.openCustomSnooze,
}));

vi.mock("@/lib/store/appStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/appStore")>()),
  snoozeThread: mocks.snoozeThread,
  wakeThread: mocks.wakeThread,
}));

import { getState, store } from "@/lib/store/appStore";
import { runCommand } from "./use-keyboard-shortcuts";

// A Tuesday morning, local time.
const NOW = new Date(2026, 11, 1, 10, 0, 0);

function select(patch: Partial<ThreadSummary> = {}) {
  const thread = {
    thread_id: "t1",
    host: "host_a",
    harness: "claude_code",
    title: "t1",
    pinned: false,
    snoozed_until: null,
    last_activity: "2026-12-01T09:00:00.000Z",
    agent_state: "idle",
    needs_attention: false,
    pending_guest_requests: 0,
    unread: false,
    tab: "done",
    section: "active",
    working: false,
    ...patch,
  } as ThreadSummary;
  const state = getState();
  store.setState({
    ...state,
    threads: { t1: thread },
    ui: { ...state.ui, route: { kind: "thread", threadId: "t1" }, selectedThreadId: "t1" },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  for (const mock of [mocks.snoozeThread, mocks.wakeThread, mocks.openCustomSnooze]) {
    mock.mockClear();
  }
});

afterEach(() => {
  vi.useRealTimers();
  const state = getState();
  store.setState({
    ...state,
    threads: {},
    ui: { ...state.ui, route: { kind: "inbox" }, selectedThreadId: null },
  });
});

describe("the Snooze shortcut", () => {
  it("snoozes until the soonest configured option, not the first listed or a default", () => {
    // Listed out of order, and neither is a default (1 hour, 3 hours, …).
    mocks.presets = [
      { kind: "after", minutes: 240 },
      { kind: "after", minutes: 25 },
    ];
    select();
    expect(runCommand("thread.snooze")).toBe(true);
    expect(mocks.snoozeThread).toHaveBeenCalledWith(
      "t1",
      new Date(NOW.getTime() + 25 * 60_000).toISOString(),
    );
    expect(mocks.openCustomSnooze).not.toHaveBeenCalled();
  });

  it("skips a configured time of day that has already passed today", () => {
    mocks.presets = [
      { kind: "at", day: "today", time: "08:00" },
      { kind: "at", day: "tomorrow", time: "07:30" },
    ];
    select();
    expect(runCommand("thread.snooze")).toBe(true);
    expect(mocks.snoozeThread).toHaveBeenCalledWith(
      "t1",
      new Date(2026, 11, 2, 7, 30, 0).toISOString(),
    );
  });

  it("opens Custom when no options are configured, as the menus do", () => {
    mocks.presets = [];
    select();
    expect(runCommand("thread.snooze")).toBe(true);
    expect(mocks.openCustomSnooze).toHaveBeenCalledWith(["t1"]);
    expect(mocks.snoozeThread).not.toHaveBeenCalled();
  });

  it("wakes a snoozed thread instead", () => {
    mocks.presets = [{ kind: "after", minutes: 25 }];
    select({ snoozed_until: new Date(NOW.getTime() + 3_600_000).toISOString() });
    expect(runCommand("thread.snooze")).toBe(true);
    expect(mocks.wakeThread).toHaveBeenCalledWith("t1");
    expect(mocks.snoozeThread).not.toHaveBeenCalled();
  });
});
