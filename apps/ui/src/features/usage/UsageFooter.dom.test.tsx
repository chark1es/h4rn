// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Usage } from "@/gen";

const mock = vi.hoisted(() => ({
  threads: {} as Record<string, unknown>,
  live: {} as Record<string, unknown>,
}));

vi.mock("@/lib/store/appStore", () => ({
  useApp: (selector: (state: unknown) => unknown) => selector({ threads: mock.threads }),
}));

vi.mock("./usageStore", () => ({
  useUsage: (selector: (state: unknown) => unknown) => selector({ live: mock.live }),
}));

const { UsageFooter } = await import("./UsageFooter");

function usage(overrides: Partial<Usage> = {}): Usage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cost_micros: 0,
    duration_ms: 0,
    generation_ms: 0,
    tps: 0,
    ...overrides,
  };
}

function tick(runId: string, overrides: Partial<Usage> = {}) {
  return {
    thread_id: "thread_1",
    run_id: runId,
    usage: usage(overrides),
    ttft_ms: 5_700,
    tps: null,
    elapsed_ms: 249_000,
    tool_ms: 0,
    at: "2026-01-01T00:04:09Z",
  };
}

beforeEach(() => {
  mock.threads = {};
  mock.live = {};
});

afterEach(cleanup);

describe("the usage footer", () => {
  it("shows the thread's totals once the turn a tick came from has ended", () => {
    // Claude reports a turn's tokens only when it ends, so its ticks carry 0.
    // A finished turn's last tick used to win over the summary and freeze the
    // footer at "0 tokens" and that turn's active time.
    mock.threads.thread_1 = {
      usage: usage({ input_tokens: 9_000, output_tokens: 3_400, duration_ms: 60_000, tps: 42 }),
      ttft_ms: 640,
      context_fill_percent: null,
    };
    mock.live.thread_1 = tick("turn_old");

    render(<UsageFooter threadId="thread_1" />);
    expect(screen.getByText("12.4K tokens")).toBeTruthy();
    expect(screen.getByText("42 tok/s")).toBeTruthy();
    expect(screen.getByText("1m 00s active")).toBeTruthy();
  });

  it("adds the running turn to what earlier turns spent", () => {
    mock.threads.thread_1 = {
      usage: usage({ input_tokens: 9_000, output_tokens: 1_000, duration_ms: 60_000 }),
      ttft_ms: 640,
      context_fill_percent: null,
      active_turn_id: "turn_now",
    };
    mock.live.thread_1 = tick("turn_now", { input_tokens: 2_000, output_tokens: 400 });

    render(<UsageFooter threadId="thread_1" />);
    expect(screen.getByText("12.4K tokens")).toBeTruthy();
    expect(screen.getByText("5m 09s active")).toBeTruthy();
    expect(screen.getByText("TTFT 5.7s")).toBeTruthy();
  });
});
