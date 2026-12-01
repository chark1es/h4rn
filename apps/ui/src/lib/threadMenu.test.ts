import { describe, expect, it } from "vitest";

import type { ThreadSummary } from "@/gen";
import { threadMenuModel } from "./threadMenu";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    thread_id: "t1",
    parent_thread_id: null,
    host: "host_a",
    harness: "claude_code",
    title: "Refactor the daemon",
    workspace_path: "/work/h4rn",
    model: "opus",
    runtime_mode: "approval_required",
    reasoning_efforts: [],
    models: [],
    fast: false,
    tab: "done",
    placed_by_user: false,
    pinned: false,
    snoozed_until: null,
    last_activity: "2026-01-01T10:00:00.000Z",
    agent_state: "idle",
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cost_micros: 0,
      duration_ms: 0,
      generation_ms: 0,
      tps: 0,
    },
    needs_attention: false,
    pending_guest_requests: 0,
    unread: false,
    resume_at: null,
    rewind: "handoff",
    file_rewind: false,
    limit: null,
    ttft_ms: null,
    context_window: null,
    context_fill_percent: null,
    queued_count: 0,
    queue_revision: 0,
    steer: true,
    section: "active",
    working: false,
    ...overrides,
  };
}

const model = (patch: Partial<ThreadSummary>, lifecycle = true) =>
  threadMenuModel(thread(patch), { now: NOW, lifecycle });

describe("threadMenuModel", () => {
  it("offers Pin, Settle, Snooze and Follow settings on an active thread", () => {
    expect(model({})).toEqual({
      pin: "pin",
      settle: "settle",
      snooze: "snooze",
      snoozeDisabled: false,
      autoSettle: "follow",
      share: true,
      rowAction: "settle",
    });
  });

  it("offers Unpin on a pinned thread", () => {
    expect(model({ pinned: true, section: "pinned" }).pin).toBe("unpin");
  });

  it("offers Un-settle, hides sharing and un-settles on hover for a settled thread", () => {
    const settled = model({ settled_override: "settled", section: "settled" });
    expect(settled.settle).toBe("unsettle");
    expect(settled.share).toBe(false);
    expect(settled.rowAction).toBe("unsettle");
  });

  it("offers Wake instead of Snooze on a snoozed thread", () => {
    const snoozed = model({ snoozed_until: "2026-01-01T13:00:00.000Z", section: "snoozed" });
    expect(snoozed.snooze).toBe("wake");
    expect(snoozed.rowAction).toBe("wake");
    expect(snoozed.snoozeDisabled).toBe(false);
  });

  it("still lets a working thread be settled; the daemon says why when it refuses", () => {
    const working = model({ working: true, section: "working", agent_state: "thinking" });
    expect(working.settle).toBe("settle");
    expect(working.rowAction).toBe("settle");
  });

  it("disables Snooze while a guest message waits or a turn is queued", () => {
    expect(model({ pending_guest_requests: 1 }).snoozeDisabled).toBe(true);
    expect(model({ agent_state: "queued" }).snoozeDisabled).toBe(true);
  });

  it("checks Never when the thread opted out of auto-settle", () => {
    expect(model({ auto_settle_disabled_at: "2026-01-01T09:00:00.000Z" }).autoSettle).toBe("never");
  });

  it("hides auto-settle on an older daemon but keeps pin, settle and snooze", () => {
    // An older daemon sends no section, working or stored settlement.
    const { section: _section, working: _working, ...legacy } = thread({ tab: "settled" });
    const old = threadMenuModel(legacy, { now: NOW, lifecycle: false });
    expect(old.autoSettle).toBeNull();
    expect(old.settle).toBe("unsettle");
    expect(old.pin).toBe("pin");
    expect(old.snooze).toBe("snooze");
  });
});
