// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocalePreference } from "@/lib/i18n";
import type { AppUpdateBridge, AppUpdateState } from "@/lib/platform/appUpdate";

vi.mock("@/lib/toast", () => ({ pushToast: vi.fn() }));

import {
  applyUpdateState,
  connectAppUpdateBridgeForTests,
  resetAppUpdateStoreForTests,
} from "./appUpdateStore";
import { SidebarUpdatePill } from "./SidebarUpdatePill";

function state(overrides: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    enabled: true,
    status: "idle",
    currentVersion: "1.0.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    autoCheck: true,
    notAppliedVersion: null,
    revision: 0,
    ...overrides,
  };
}

const ready = state({
  status: "downloaded",
  availableVersion: "1.1.0",
  downloadedVersion: "1.1.0",
  downloadPercent: 100,
  canRetry: true,
});

function bridge(): AppUpdateBridge {
  return {
    state: vi.fn(async () => ready),
    check: vi.fn(async () => ready),
    download: vi.fn(async () => ready),
    install: vi.fn(async () => ready),
    setAuto: vi.fn(async () => ready),
    onState: vi.fn(async () => () => undefined),
  };
}

function pill(): string {
  return screen.getByRole("status").textContent ?? "";
}

beforeEach(() => resetAppUpdateStoreForTests());

afterEach(async () => {
  cleanup();
  resetAppUpdateStoreForTests();
  await setLocalePreference("en");
});

describe("SidebarUpdatePill", () => {
  it("never renders without the desktop shell", () => {
    applyUpdateState(ready);
    const { container } = render(<SidebarUpdatePill />);
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when there is nothing to do", () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState(state({ status: "up-to-date" }));
    const { container } = render(<SidebarUpdatePill />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the download progress", () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState(
      state({ status: "downloading", availableVersion: "1.1.0", downloadPercent: 42 }),
    );
    render(<SidebarUpdatePill />);
    expect(pill()).toBe("Downloading update… 42%");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers Restart to update once downloaded, in the accent", () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(ready);
    render(<SidebarUpdatePill />);
    expect(pill()).toBe("h4rn 1.1.0 is readyRestart to update");
    const restart = screen.getByRole("button", { name: "Restart to update" });
    expect(restart.className).toContain("primary");
    fireEvent.click(restart);
    expect(active.install).toHaveBeenCalledWith("1.1.0");
  });

  it("opens the release notes from the version", async () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState({ ...ready, releaseNotes: "Faster restarts." });
    render(<SidebarUpdatePill />);
    fireEvent.click(screen.getByRole("button", { name: "h4rn 1.1.0 is ready" }));
    expect(await screen.findByText("Faster restarts.")).toBeTruthy();
  });

  it("says when an update did not apply and offers a retry", () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState({ ...ready, notAppliedVersion: "1.1.0" });
    render(<SidebarUpdatePill />);
    expect(pill()).toBe("Update 1.1.0 did not applyTry again");
  });

  it("retries a failed download with a quiet button", () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(
      state({ status: "available", availableVersion: "1.1.0", errorContext: "download" }),
    );
    render(<SidebarUpdatePill />);
    expect(pill()).toBe("h4rn 1.1.0 did not downloadRetry");
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.className).toContain("secondary");
    fireEvent.click(retry);
    expect(active.download).toHaveBeenCalled();
  });

  it("reports a failed install with a retry", () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState({ ...ready, errorContext: "install" });
    render(<SidebarUpdatePill />);
    expect(pill()).toBe("h4rn 1.1.0 did not installTry again");
  });

  it("words every state in the active language", async () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState(ready);
    render(<SidebarUpdatePill />);
    await act(() => setLocalePreference("es"));
    expect(pill()).toBe("h4rn 1.1.0 está listaReiniciar para actualizar");
    await act(() => setLocalePreference("ja"));
    expect(pill()).toBe("h4rn 1.1.0 の準備ができました再起動してアップデート");
  });
});
