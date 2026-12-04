// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { ThreadSummary, ToolCall } from "@/gen";
import { setShowToolCalls } from "@/lib/chatSettings";
import type { StreamTurn, TurnItem } from "@/lib/store/projection";
import { TurnBlock } from "./TurnBlock";

const summary: ThreadSummary = {
  thread_id: "thread_1",
  parent_thread_id: null,
  host: "host_1",
  harness: "claude_code",
  title: "Fix the parser",
  workspace_path: "/work",
  model: "claude-sonnet",
  runtime_mode: "approval_required",
  reasoning_efforts: [],
  reasoning_efforts_reported: false,
  models: [],
  fast: false,
  tab: "done",
  placed_by_user: false,
  pinned: false,
  snoozed_until: null,
  last_activity: "2026-01-01T00:00:00Z",
  agent_state: "done",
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
  queued_count: 0,
  queue_revision: 0,
  steer: false,
  resume_at: null,
  limit: null,
  ttft_ms: null,
  context_window: null,
  context_fill_percent: null,
  rewind: "handoff",
  file_rewind: false,
};

function call(id: string, name: string, extra: Partial<ToolCall> = {}): TurnItem {
  return {
    kind: "tool",
    itemId: id,
    toolCall: {
      tool_call_id: id,
      name,
      status: "completed",
      summary: `${name} target`,
      input: { path: `/work/${id}.ts` },
      output: `output of ${id}`,
      started_at: "2026-01-01T00:00:00Z",
      completed_at: "2026-01-01T00:00:00.200Z",
      ...extra,
    },
  };
}

function say(id: string, text: string): TurnItem {
  return {
    kind: "message",
    itemId: id,
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
  };
}

function turn(items: TurnItem[]): StreamTurn {
  return {
    id: "turn_1",
    startedAt: "2026-01-01T00:00:00Z",
    status: "completed",
    items,
    usage: null,
    changes: null,
  };
}

function show(value: StreamTurn) {
  return render(
    <TurnBlock
      turn={value}
      turns={[value]}
      threadId="thread_1"
      summary={summary}
      onReply={() => {}}
    />,
  );
}

afterEach(() => {
  cleanup();
  setShowToolCalls(true);
});

describe("tool calls in a turn", () => {
  it("folds a run of calls under one line, closed until opened", () => {
    show(
      turn([
        say("m1", "Looking around."),
        call("t1", "Read"),
        call("t2", "Read"),
        call("t3", "Bash", { status: "failed" }),
        say("m2", "Found it."),
      ]),
    );

    // The visible summary is the fold's name, so a screen reader hears what
    // ran and what failed without opening it.
    const fold = screen.getByRole("button", { name: /3 tool calls.*Read 2 · Bash.*1 failed/ });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toContain("3 tool calls");
    expect(fold.textContent).toContain("Read 2 · Bash");
    expect(fold.textContent).toContain("1 failed");
    expect(screen.queryByRole("button", { name: /Read target/ })).toBeNull();

    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    // Each call is named by what it did, and says it opens a dialog.
    const reads = screen.getAllByRole("button", { name: /Read target/ });
    expect(reads).toHaveLength(2);
    expect(reads[0]?.getAttribute("aria-haspopup")).toBe("dialog");
  });

  it("keeps each run between the messages it came between", () => {
    const { container } = show(
      turn([say("m1", "First."), call("t1", "Read"), say("m2", "Second."), call("t2", "Edit")]),
    );
    const order = [...container.querySelectorAll(".stream-prose, .q-tools")].map((node) =>
      node.classList.contains("q-tools") ? "tools" : node.textContent,
    );
    expect(order).toEqual(["First.", "tools", "Second.", "tools"]);
  });

  it("keeps one fold across a blank line the harness sent between calls", () => {
    const { container } = show(
      turn([call("t1", "Read"), say("m1", "\n\n"), call("t2", "Read"), say("m2", "Done.")]),
    );
    expect(container.querySelectorAll(".q-tools")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^2 tool calls/ })).toBeTruthy();
  });

  it("opens a call's input and output in a modal", () => {
    show(turn([call("t1", "Grep")]));

    fireEvent.click(screen.getByRole("button", { name: /Grep target/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Input")).toBeTruthy();
    expect(dialog.textContent).toContain('"path": "/work/t1.ts"');
    expect(dialog.textContent).toContain("output of t1");
  });

  it("leaves only the agent's words when tool calls are hidden", () => {
    setShowToolCalls(false);
    const { container } = show(
      turn([say("m1", "First."), call("t1", "Read"), call("t2", "Bash"), say("m2", "Second.")]),
    );
    expect(container.querySelector(".q-tools")).toBeNull();
    expect(container.textContent).toContain("First.");
    expect(container.textContent).toContain("Second.");
  });
});
