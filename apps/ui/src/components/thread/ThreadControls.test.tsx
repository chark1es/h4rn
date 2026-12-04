// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { ThreadSummary } from "@/gen";
import { installPopupStubs } from "@/test/popups";
import { ThreadControls } from "./ThreadControls";

const mock = vi.hoisted(() => ({
  actions: {
    setThreadFast: vi.fn(async () => true),
    setThreadModel: vi.fn(async () => true),
    setThreadReasoningEffort: vi.fn(async () => true),
    setThreadRuntimeMode: vi.fn(async () => true),
  },
  agents: [] as {
    id: string;
    modes: { id: string }[];
    models: { id: string }[];
    efforts?: string[];
  }[],
}));

vi.mock("@/lib/store/appStore", () => ({
  setThreadFast: mock.actions.setThreadFast,
  setThreadModel: mock.actions.setThreadModel,
  setThreadReasoningEffort: mock.actions.setThreadReasoningEffort,
  setThreadRuntimeMode: mock.actions.setThreadRuntimeMode,
}));

vi.mock("@/features/harnesses/harnessStore", () => ({
  useHarnesses: () => mock.agents,
}));

vi.mock("@/features/proxy/proxyStore", () => ({
  useProxyCatalog: () => undefined,
  useProxy: () => undefined,
  proxyModelsFor: () => [],
}));

function summary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    thread_id: "th_1",
    parent_thread_id: null,
    host: "host_1",
    harness: "claude_code",
    title: "A thread",
    workspace_path: "/w",
    model: "claude-sonnet-5-5",
    runtime_mode: "approval_required",
    reasoning_efforts: [],
    reasoning_efforts_reported: false,
    models: [],
    fast: false,
    tab: "working",
    placed_by_user: false,
    pinned: false,
    snoozed_until: null,
    last_activity: "2026-01-01T00:00:00Z",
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
    ttft_ms: null,
    context_window: null,
    context_fill_percent: null,
    needs_attention: false,
    pending_guest_requests: 0,
    unread: false,
    resume_at: null,
    rewind: "handoff",
    file_rewind: false,
    limit: null,
    queued_count: 0,
    queue_revision: 0,
    steer: true,
    ...overrides,
  };
}

beforeAll(installPopupStubs);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mock.agents = [];
  window.localStorage.clear();
});

/** Opens a menu trigger the way a mouse does. */
function press(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

const permissionTrigger = () => screen.getByRole("button", { name: /^Permissions:/ });
const modelTrigger = () => screen.getByRole("button", { name: /^Model:/ });

/** Opens the model panel (model, reasoning level, speed) and returns it. */
function openModelPanel(): HTMLElement {
  fireEvent.click(modelTrigger());
  const panel = document.querySelector<HTMLElement>("[data-model-selector]");
  if (!panel) throw new Error("the model panel did not open");
  return panel;
}

/** The panel's reasoning levels, or null when the model offers none. */
function effortGroup(): HTMLElement | null {
  return screen.queryByRole("group", { name: "Reasoning effort" });
}

function levelsOffered(): (string | null)[] {
  const group = effortGroup();
  if (!group) throw new Error("no reasoning levels");
  return within(group)
    .getAllByRole("button")
    .map((row) => row.textContent);
}

const level = (name: string) =>
  within(effortGroup() ?? document.body).getByRole("button", { name });
const speedRow = () => screen.queryByRole("radiogroup", { name: "Speed" });
const fastOption = () => screen.getByRole("radio", { name: /Fast/ });

describe("ThreadControls", () => {
  it("shows the model, and names the mode only when it differs from the default", () => {
    render(<ThreadControls summary={summary({ runtime_mode: "full_access" })} />);
    expect(modelTrigger().textContent).toContain("claude-sonnet-5-5");
    expect(permissionTrigger().textContent).toBe("Full access");
    cleanup();

    render(<ThreadControls summary={summary()} />);
    // The default mode is a quiet glyph, still named for screen readers.
    expect(permissionTrigger().textContent).toBe("");
    expect(permissionTrigger().getAttribute("aria-label")).toBe("Permissions: Approval required");
  });

  it("changes the permission mode from its segmented row", () => {
    render(<ThreadControls summary={summary()} />);
    press(permissionTrigger());
    const row = screen.getByRole("group", { name: "Permission mode" });
    expect(
      within(row)
        .getAllByRole("menuitemradio")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual(["Approval required", "Auto-accept edits", "Plan", "Full access"]);
    fireEvent.click(within(row).getByRole("menuitemradio", { name: "Plan" }));
    expect(mock.actions.setThreadRuntimeMode).toHaveBeenCalledWith("th_1", "plan");
  });

  it("opens the permission menu from the shortcut event", () => {
    render(<ThreadControls summary={summary()} />);
    act(() => {
      window.dispatchEvent(new CustomEvent("rein:permissions"));
    });
    expect(screen.getByRole("menuitemradio", { name: "Plan" })).toBeTruthy();
  });

  it("offers effort and fast only where the harness has them", () => {
    render(
      <ThreadControls
        summary={summary({ harness: "codex", reasoning_effort: "high", fast_available: true })}
      />,
    );
    expect(modelTrigger().textContent).toContain("High");
    openModelPanel();
    expect(level("High").getAttribute("aria-pressed")).toBe("true");
    expect(speedRow()).toBeTruthy();
    expect(fastOption()).toBeTruthy();
    cleanup();

    render(<ThreadControls summary={summary({ harness: "opencode" })} />);
    openModelPanel();
    expect(effortGroup()).toBeNull();
    expect(speedRow()).toBeNull();
  });

  it("changes the level and turns Fast on from the panel", () => {
    render(
      <ThreadControls
        summary={summary({ harness: "codex", model: "gpt-a", fast_available: true })}
      />,
    );
    const panel = openModelPanel();
    fireEvent.click(level("Low"));
    expect(mock.actions.setThreadReasoningEffort).toHaveBeenCalledWith("th_1", "low");
    // A level applies at once and leaves the panel open for the speed.
    expect(panel.isConnected).toBe(true);
    fireEvent.click(fastOption());
    expect(mock.actions.setThreadFast).toHaveBeenCalledWith("th_1", true);
  });

  it("hides the Fast row when the model's tier is unknown", () => {
    // Nothing has described this model (an older daemon, or a model this
    // thread never ran): the harness-wide answer must not offer the row.
    render(<ThreadControls summary={summary({ harness: "codex", model: "gpt-c" })} />);
    openModelPanel();
    expect(speedRow()).toBeNull();
  });

  it("drops the Fast row when a switch lands on a model without one", () => {
    const models = ["gpt-a", "gpt-b"];
    render(
      <ThreadControls
        summary={summary({ harness: "codex", model: "gpt-a", models, fast_available: true })}
      />,
    );
    openModelPanel();
    expect(fastOption()).toBeTruthy();
    cleanup();

    // The daemon reports the new model has no service tier: the row is gone.
    render(
      <ThreadControls
        summary={summary({ harness: "codex", model: "gpt-b", models, fast_available: false })}
      />,
    );
    openModelPanel();
    expect(speedRow()).toBeNull();
  });

  it("keeps a checked Fast row when the model has no tier, so it can be turned off", () => {
    render(
      <ThreadControls
        summary={summary({ harness: "codex", model: "gpt-b", fast: true, fast_available: false })}
      />,
    );
    openModelPanel();
    expect(screen.getByText("This model has no fast tier")).toBeTruthy();
    expect(fastOption().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }));
    expect(mock.actions.setThreadFast).toHaveBeenCalledWith("th_1", false);
  });

  it("shows a note, not a mode row, for an agent whose modes are unknown", () => {
    mock.agents = [{ id: "demo", modes: [{ id: "code" }], models: [{ id: "m-1" }] }];
    render(
      <ThreadControls summary={summary({ harness: "acp", agent_id: "demo", model: "m-1" })} />,
    );
    press(permissionTrigger());
    // rein maps none of the agent's ids, so it offers no mode instead of
    // pretending the built-in four are available.
    expect(screen.queryByRole("group", { name: "Permission mode" })).toBeNull();
    expect(screen.getByText(/the agent manages its own mode/)).toBeTruthy();
  });

  it("offers an agent's probed levels only on its default model, before a session", () => {
    mock.agents = [{ id: "demo", modes: [], models: [{ id: "m-1" }], efforts: ["low", "high"] }];
    render(
      <ThreadControls summary={summary({ harness: "acp", agent_id: "demo", model: "default" })} />,
    );
    openModelPanel();
    expect(levelsOffered()).toEqual(["Default", "Low", "High"]);
    cleanup();

    // The probe said nothing about a concrete model's levels.
    render(
      <ThreadControls summary={summary({ harness: "acp", agent_id: "demo", model: "m-1" })} />,
    );
    openModelPanel();
    expect(effortGroup()).toBeNull();
  });

  it("can always reset a saved level, even one no longer offered", () => {
    mock.agents = [{ id: "demo", modes: [], models: [{ id: "m-1" }], efforts: [] }];
    render(
      <ThreadControls
        summary={summary({
          harness: "acp",
          agent_id: "demo",
          model: "m-1",
          reasoning_effort: "max",
          reasoning_efforts: [],
          reasoning_efforts_reported: true,
        })}
      />,
    );
    openModelPanel();
    // The saved level still shows, checked, beside the default that clears it.
    expect(levelsOffered()).toEqual(["Default", "Max"]);
    expect(level("Max").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(level("Default"));
    expect(mock.actions.setThreadReasoningEffort).toHaveBeenCalledWith("th_1", null);
  });

  it("trusts a live ACP session that reports no levels", () => {
    mock.agents = [{ id: "demo", modes: [], models: [{ id: "m-1" }], efforts: ["low", "high"] }];
    render(
      <ThreadControls
        summary={summary({
          harness: "acp",
          agent_id: "demo",
          model: "default",
          reasoning_efforts: [],
          reasoning_efforts_reported: true,
        })}
      />,
    );
    openModelPanel();
    expect(effortGroup()).toBeNull();
  });

  it("offers the agent's advertised modes and the live session's models", () => {
    mock.agents = [
      {
        id: "demo",
        modes: [{ id: "acceptEdits" }, { id: "bypassPermissions" }],
        models: [{ id: "m-1" }, { id: "m-2" }],
      },
    ];
    render(
      <ThreadControls
        summary={summary({ harness: "acp", agent_id: "demo", model: "m-1", models: ["m-3"] })}
      />,
    );
    press(permissionTrigger());
    const modes = screen.getAllByRole("menuitemradio").map((row) => row.getAttribute("aria-label"));
    expect(modes).toEqual(["Auto-accept edits", "Full access"]);
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });

    const panel = openModelPanel();
    // A thread's rail holds only its own harness.
    expect(
      within(screen.getByRole("toolbar", { name: "Harnesses" }))
        .getAllByRole("button")
        .map((tab) => tab.getAttribute("aria-label")),
    ).toEqual(["Favorites", "ACP · demo"]);
    // The live session's catalogue wins over the probe's cached list.
    const listed = within(panel)
      .getAllByRole("option")
      .map((row) => row.textContent);
    expect(listed).toEqual([expect.stringContaining("m-1"), expect.stringContaining("m-3")]);
  });

  it("switches to a listed model, or to an id typed into the search", async () => {
    render(
      <ThreadControls
        summary={summary({ harness: "codex", model: "gpt-a", models: ["gpt-a", "gpt-b"] })}
      />,
    );
    openModelPanel();
    fireEvent.click(screen.getByRole("option", { name: /gpt-b/ }));
    expect(mock.actions.setThreadModel).toHaveBeenCalledWith("th_1", "gpt-b");
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: "Search Codex models" })).toBeNull(),
    );

    openModelPanel();
    const search = screen.getByRole("combobox", { name: "Search Codex models" });
    fireEvent.change(search, { target: { value: "my-alias" } });
    fireEvent.click(screen.getByRole("option", { name: /Use “my-alias”/ }));
    expect(mock.actions.setThreadModel).toHaveBeenCalledWith("th_1", "my-alias");
  });
});
