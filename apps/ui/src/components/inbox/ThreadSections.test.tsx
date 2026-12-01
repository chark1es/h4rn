// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { installPopupStubs } from "@/test/popups";

vi.mock("@/features/harnesses/harnessStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/harnesses/harnessStore")>();
  return { ...actual, useHarnessVersions: () => undefined, useHarnesses: () => 0 };
});

import { reloadThreadSettings, setGroupByProject } from "@/features/threads/settings";
import type { ThreadSummary } from "@/gen";
import { getState, store } from "@/lib/store/appStore";
import { Sidebar } from "../shell/Sidebar";
import { PhoneInbox } from "./PhoneInbox";

const LATER = new Date(Date.now() + 3_600_000).toISOString();

function thread(id: string, title: string, patch: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    thread_id: id,
    parent_thread_id: null,
    host: "host_a",
    harness: "claude_code",
    title,
    workspace_path: `/work/${patch.workspace_path ?? "api"}`,
    model: "claude-sonnet",
    runtime_mode: "approval_required",
    reasoning_efforts: [],
    models: [],
    fast: false,
    tab: "done",
    placed_by_user: false,
    pinned: false,
    snoozed_until: null,
    last_activity: new Date().toISOString(),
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
    steer: false,
    section: "active",
    working: false,
    created_at: new Date().toISOString(),
    ...patch,
  };
}

function seed(threads: ThreadSummary[]) {
  store.setState({
    ...getState(),
    loadingThreads: false,
    threadLifecycle: 2,
    hosts: {
      host_a: {
        host_id: "host_a",
        name: "atlas",
        platform: "linux",
        online: true,
        last_seen: new Date().toISOString(),
        harnesses: ["claude_code"],
        latency_ms: null,
        path: null,
      },
    },
    threads: Object.fromEntries(threads.map((item) => [item.thread_id, item])),
    ui: { ...getState().ui, route: { kind: "inbox" }, selectedThreadId: null, query: "" },
  });
}

const EVERY_SECTION = [
  thread("t_pin", "Pinned work", { pinned: true, section: "pinned" }),
  thread("t_active", "Active work"),
  thread("t_busy", "Busy work", {
    working: true,
    section: "working",
    tab: "working",
    agent_state: "thinking",
  }),
  thread("t_nap", "Napping work", { snoozed_until: LATER, section: "snoozed" }),
  thread("t_old", "Settled work", {
    settled_override: "settled",
    settled_at: new Date().toISOString(),
    section: "settled",
    tab: "settled",
  }),
];

beforeAll(installPopupStubs);
beforeEach(() => {
  window.localStorage.clear();
  reloadThreadSettings();
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  reloadThreadSettings();
});

const titles = () => screen.queryAllByRole("option").map((row) => row.textContent ?? "");

describe("the phone inbox's sections", () => {
  it("lists Pinned and Active, and folds Working, Snoozed and Settled away", () => {
    seed(EVERY_SECTION);
    render(<PhoneInbox />);
    const shown = titles();
    expect(shown.some((row) => row.includes("Pinned work"))).toBe(true);
    expect(shown.some((row) => row.includes("Active work"))).toBe(true);
    expect(shown.some((row) => row.includes("Busy work"))).toBe(false);
    expect(shown.some((row) => row.includes("Napping work"))).toBe(false);
    expect(shown.some((row) => row.includes("Settled work"))).toBe(false);
    for (const name of ["Working", "Snoozed", "Settled"]) {
      const heading = screen.getByRole("button", { name: new RegExp(`^${name}\\s*1`) });
      expect(heading.getAttribute("aria-expanded")).toBe("false");
    }
    // No more tabs.
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByText("Done")).toBeNull();
  });

  it("opens a section and remembers it on this device", async () => {
    seed(EVERY_SECTION);
    render(<PhoneInbox />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Settled\s*1/ }));
    });
    expect(titles().some((row) => row.includes("Settled work"))).toBe(true);
    expect(window.localStorage.getItem("h4rn.threads")).toContain('"settled":true');
  });

  it("keeps the open thread visible in a closed section", () => {
    seed(EVERY_SECTION);
    store.setState({ ...getState(), ui: { ...getState().ui, selectedThreadId: "t_old" } });
    render(<PhoneInbox />);
    expect(titles().some((row) => row.includes("Settled work"))).toBe(true);
  });

  it("names Settled even when it is empty, and hides empty Working and Snoozed", () => {
    seed([thread("t_active", "Active work")]);
    render(<PhoneInbox />);
    expect(screen.getByRole("button", { name: /^Settled\s*0/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Working/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Snoozed/ })).toBeNull();
  });

  it("groups Active threads into project folders when this device asks for it", () => {
    seed([
      ...EVERY_SECTION,
      thread("t_web", "Web work", { workspace_path: "/work/web" } as Partial<ThreadSummary>),
    ]);
    setGroupByProject(true);
    render(<PhoneInbox />);
    const folders = screen.getAllByRole("region", { name: /atlas/ });
    expect(folders.length).toBeGreaterThanOrEqual(2);
    // The Working section is off in this mode, so a working thread is in its folder.
    expect(screen.queryByRole("button", { name: /^Working/ })).toBeNull();
    const api = screen.getByRole("region", { name: /^api/ });
    expect(within(api).getByText("Busy work")).toBeTruthy();
    // Pinned stays above the folders, not inside one.
    expect(within(api).queryByText("Pinned work")).toBeNull();
    expect(titles().some((row) => row.includes("Pinned work"))).toBe(true);
  });
});

describe("the desktop sidebar's sections", () => {
  it("shows one list with the folding sections and no tabs", () => {
    seed(EVERY_SECTION);
    render(<Sidebar />);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByRole("button", { name: /^Working\s*1/ })).toBeTruthy();
    // One list: no Projects heading until grouping is turned on.
    expect(screen.queryByText("Projects")).toBeNull();
    // Rows outside a folder lead with their project.
    const active = screen.getByRole("option", { name: /Active work/ });
    expect(active.textContent).toContain("api");
  });

  it("shows project folders and the Projects heading when grouping is on", () => {
    seed(EVERY_SECTION);
    setGroupByProject(true);
    render(<Sidebar />);
    expect(screen.getByText("Projects")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Working/ })).toBeNull();
  });
});
