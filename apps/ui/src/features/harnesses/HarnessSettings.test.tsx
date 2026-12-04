// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/store/appStore", () => ({
  useApp: (selector: (state: unknown) => unknown) => selector({ connection: { status: "online" } }),
}));

const store = vi.hoisted(() => {
  const base = {
    rows: [] as unknown[],
    loaded: true,
    loading: false,
    error: null,
    agents: [],
    agentsLoaded: true,
    agentsError: null,
    probes: {},
    probing: {},
    updating: {} as Record<string, boolean>,
    output: {} as Record<string, string[]>,
    results: {} as Record<string, { ok: boolean; message: string }>,
    updatingAll: false,
  };
  return {
    base,
    state: { ...base },
    updateHarness: vi.fn(() => Promise.resolve()),
    updateAllHarnesses: vi.fn(() => Promise.resolve()),
  };
});

vi.mock("./harnessStore", () => ({
  useHarnessVersions: () => undefined,
  useAcpAgents: () => undefined,
  useHarnesses: (selector: (state: unknown) => unknown) => selector(store.state),
  loadHarnessVersions: () => Promise.resolve(),
  updateHarness: store.updateHarness,
  updateAllHarnesses: store.updateAllHarnesses,
  probeAcpAgent: () => Promise.resolve(null),
  addAcpAgent: () => Promise.resolve(null),
  updateAcpAgent: () => Promise.resolve(null),
  removeAcpAgent: () => Promise.resolve(null),
  loadAcpAgentSpec: () => Promise.resolve({}),
}));

import type { HarnessVersionInfo } from "@/gen";
import { HarnessSettings, statusText } from "./HarnessSettings";

describe("ACP agent form layout", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps one environment row together and stacks it on a phone", async () => {
    render(<HarnessSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /Add ACP agent/ }));

    const name = await screen.findByLabelText("Environment name 1");
    const value = screen.getByLabelText("Environment value 1");
    const remove = screen.getByLabelText("Remove environment row 1");
    const row = name.closest(".q-acp-row");
    expect(row).not.toBeNull();
    // The name, value and Remove are one row the phone can stack.
    expect(row?.querySelector('[aria-label="Environment value 1"]')).toBe(value);
    expect(row?.querySelector('[aria-label="Remove environment row 1"]')).toBe(remove);

    // The phone breakpoint stacks the three controls and gives each a
    // comfortable 44 px target; a single row would squeeze them.
    const css = readFileSync("src/styles/quiet.css", "utf8");
    expect(css).toMatch(
      /@media \(max-width: 639px\) \{[\s\S]*?\.q-acp-row \{[\s\S]*?flex-direction: column;[\s\S]*?\.q-acp-row \.q-input,[\s\S]*?\.q-acp-row \.q-btn \{[\s\S]*?min-height: 44px;/,
    );
    expect(css).toContain(".q-acp-row .q-acp-name");
    expect(css).toContain(".q-acp-row .q-acp-value");
  });
});

describe("harness row status", () => {
  const row = (fields: Partial<HarnessVersionInfo>): HarnessVersionInfo => ({
    harness: "codex",
    installed: null,
    latest: null,
    update_available: false,
    method: { kind: "unavailable" },
    path: null,
    ...fields,
  });

  it("calls a CLI whose version did not answer in time installed, not missing", () => {
    expect(statusText(row({ version_timed_out: true }))).toBe(
      "Installed · version didn't answer in time",
    );
    expect(statusText(row({}))).toBe("Not installed");
    // An older daemon omits the flag: missing, as before.
    const older = row({});
    delete older.version_timed_out;
    expect(statusText(older)).toBe("Not installed");
  });
});

describe("harness rows, as T3 Code lists providers", () => {
  const codex: HarnessVersionInfo = {
    harness: "codex",
    installed: "0.172.0",
    latest: "0.173.0",
    update_available: true,
    method: { kind: "npm", package: "@openai/codex", command: "npm i -g @openai/codex@latest" },
    path: null,
  };
  const claude: HarnessVersionInfo = {
    harness: "claude_code",
    installed: "2.1.336",
    latest: "2.1.336",
    update_available: false,
    method: { kind: "self_update", program: "claude", args: ["update"], command: "claude update" },
    path: null,
  };
  const opencode: HarnessVersionInfo = {
    harness: "opencode",
    installed: "2.1.3",
    latest: "2.4.4",
    update_available: true,
    method: { kind: "manual", command: "brew upgrade opencode" },
    path: null,
  };

  afterEach(() => {
    cleanup();
    store.state = { ...store.base };
    store.updateHarness.mockClear();
    store.updateAllHarnesses.mockClear();
  });

  it("puts the version beside the name and the update behind its arrow", async () => {
    store.state = { ...store.base, rows: [codex, claude] };
    render(<HarnessSettings />);

    expect(screen.getByText("0.172.0")).toBeTruthy();
    expect(screen.getByText("Update available · 0.173.0")).toBeTruthy();
    // No Update button sits in the row; it lives in the arrow's popover.
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Codex: Update available, view details" }));
    expect(await screen.findByText("Install Codex 0.173.0.")).toBeTruthy();
    expect(screen.getByText("npm i -g @openai/codex@latest")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    expect(store.updateHarness).toHaveBeenCalledWith("codex");

    // Claude Code is current: a version, no arrow.
    expect(screen.queryByRole("button", { name: /Claude Code: .*view details/ })).toBeNull();
  });

  it("offers only the command for an install rein won't change", async () => {
    store.state = { ...store.base, rows: [opencode] };
    render(<HarnessSettings />);
    fireEvent.click(
      screen.getByRole("button", { name: "OpenCode: Update available, view details" }),
    );
    expect(await screen.findByText("brew upgrade opencode")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    // Nothing rein can run, so no Update all either.
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
  });

  it("updates every runnable harness from Update all", () => {
    store.state = { ...store.base, rows: [codex, claude, opencode] };
    render(<HarnessSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    expect(store.updateAllHarnesses).toHaveBeenCalledWith(["codex"]);
  });

  it("shows the update log from a button, not a dropdown", async () => {
    store.state = {
      ...store.base,
      rows: [claude],
      output: { claude_code: ["Checking for updates", "Updated to 2.1.336"] },
      results: {
        claude_code: { ok: true, message: "Updated Claude Code from 2.1.333 to 2.1.336." },
      },
    };
    render(<HarnessSettings />);

    expect(screen.getByText("Updated Claude Code from 2.1.333 to 2.1.336.")).toBeTruthy();
    expect(screen.queryByText(/Updated to 2\.1\.336/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View the Claude Code update log" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Checking for updates\nUpdated to 2.1.336");
    expect(dialog.textContent).toContain("Claude Code update log");
  });

  it("reads a failed update in the row and keeps its log", () => {
    store.state = {
      ...store.base,
      rows: [codex],
      output: { codex: ["npm ERR! EACCES"] },
      results: { codex: { ok: false, message: "npm exited with status 243." } },
    };
    render(<HarnessSettings />);
    expect(screen.getByText("Failed · npm exited with status 243.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "View the Codex update log" })).toBeTruthy();
  });

  it("shows the latest output line while an update runs", () => {
    store.state = {
      ...store.base,
      rows: [codex],
      updating: { codex: true },
      output: { codex: ["resolving", "added 1 package in 4s"] },
    };
    render(<HarnessSettings />);
    expect(screen.getByText("Updating · added 1 package in 4s")).toBeTruthy();
  });
});
