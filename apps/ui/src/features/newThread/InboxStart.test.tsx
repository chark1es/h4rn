// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSummary, Project, ThreadSummary } from "@/gen";

const mock = vi.hoisted(() => ({
  state: {
    hosts: {} as Record<string, HostSummary>,
    localHostId: "host_local" as string | null,
    threads: {} as Record<string, ThreadSummary>,
  },
  projects: [] as Project[],
  openNewThread: vi.fn(),
  openAddProject: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/lib/store/appStore", () => ({
  useApp: (selector: (state: unknown) => unknown) => selector(mock.state),
  openNewThread: mock.openNewThread,
  openAddProject: mock.openAddProject,
  navigate: mock.navigate,
}));

vi.mock("@/features/projects/store", async (importOriginal) => ({
  shortPath: (await importOriginal<typeof import("@/features/projects/store")>()).shortPath,
  useProjects: (selector: (value: unknown) => unknown) =>
    selector({ projects: mock.projects, home: "/home/me" }),
}));

import { setLocalePreference } from "@/lib/i18n";
import { clearPendingAdd, pendingAdd } from "./continueAfterAdd";
import { InboxStart } from "./InboxStart";

function host(hostId: string, name: string, online = true): HostSummary {
  return {
    host_id: hostId,
    name,
    platform: "linux",
    online,
    last_seen: "2026-01-01T00:00:00.000Z",
    harnesses: ["claude_code"],
    latency_ms: null,
    path: null,
    enabled: true,
  };
}

function project(id: string, path: string, created: string): Project {
  return {
    id,
    host: "host_local",
    path,
    name: path.split("/").at(-1) ?? path,
    created_at: created,
    git: true,
  };
}

const rows = () =>
  screen
    .getAllByRole("listitem")
    .map((item) => item.querySelector(".q-start-label")?.textContent ?? "");

beforeEach(() => {
  mock.state.hosts = { host_local: host("host_local", "atlas") };
  mock.state.localHostId = "host_local";
  mock.state.threads = {};
  mock.projects = [
    project("p_api", "/home/me/code/api", "2026-11-01T00:00:00Z"),
    project("p_web", "/home/me/code/web", "2026-11-20T00:00:00Z"),
  ];
  mock.openNewThread.mockReset();
  mock.openAddProject.mockReset();
  mock.navigate.mockReset();
  clearPendingAdd();
});

afterEach(async () => {
  cleanup();
  clearPendingAdd();
  await act(() => setLocalePreference("system"));
});

describe("inbox start screen", () => {
  it("lists recent projects first, then No project and Add project", () => {
    render(<InboxStart />);
    expect(screen.getByRole("heading", { name: "Start a thread" })).toBeTruthy();
    // The newer project leads: the same order as the New thread chooser.
    expect(rows()).toEqual(["web", "api", "No project", "Add project…"]);
    expect(screen.getByText("~/code/web")).toBeTruthy();
    // Nothing here starts a thread by itself: no second composer.
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("lists at most four projects; New thread… opens the full chooser", () => {
    mock.projects = ["a", "b", "c", "d", "e"].map((name, index) =>
      project(`p_${name}`, `/home/me/code/${name}`, `2026-11-0${index + 1}T00:00:00Z`),
    );
    render(<InboxStart />);
    expect(rows()).toEqual(["e", "d", "c", "b", "No project", "Add project…"]);
    fireEvent.click(screen.getByRole("button", { name: /New thread…/ }));
    expect(mock.openNewThread).toHaveBeenCalledWith();
  });

  it("opens the draft for a project, or a chat, in one click", () => {
    render(<InboxStart />);
    fireEvent.click(screen.getByRole("button", { name: /^api/ }));
    expect(mock.openNewThread).toHaveBeenLastCalledWith({
      host: "host_local",
      workspace: "/home/me/code/api",
    });
    fireEvent.click(screen.getByRole("button", { name: /^No project/ }));
    expect(mock.openNewThread).toHaveBeenLastCalledWith({ host: "host_local", chat: true });
  });

  it("continues Add project into a new thread", () => {
    render(<InboxStart />);
    fireEvent.click(screen.getByRole("button", { name: /^Add project…/ }));
    expect(mock.openAddProject).toHaveBeenCalled();
    // The chooser (always mounted) finishes the wait once a project is added.
    expect(pendingAdd()?.before).toBe(mock.projects);
  });

  it("offers nothing to start and says how to pair when no host is online", () => {
    mock.state.hosts = { host_local: host("host_local", "atlas", false) };
    render(<InboxStart />);
    expect(
      (screen.getByRole("button", { name: /^No project/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /New thread…/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("h4rn host").className).toContain("q-mono");
    fireEvent.click(screen.getByRole("button", { name: "Pair a device" }));
    expect(mock.navigate).toHaveBeenCalledWith({
      kind: "placeholder",
      surface: "settings",
      path: "/settings/devices",
    });
  });

  it("switches language in place", async () => {
    render(<InboxStart />);
    await act(() => setLocalePreference("es"));
    expect(screen.getByRole("heading", { name: "Iniciar un hilo" })).toBeTruthy();
    await act(() => setLocalePreference("ja"));
    expect(screen.getByRole("heading", { name: "スレッドを開始" })).toBeTruthy();
    expect(screen.queryByText("Start a thread")).toBeNull();
  });
});
