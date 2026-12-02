import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectClone } from "@/gen";
import { H4rnRequestError } from "@/lib/client/errors";
// Starts i18n with the English catalogue, as main.tsx does in the app.
import "@/lib/i18n";

const appState = { localHostId: "host_box", ui: { addProjectOpen: false } };
const request = vi.fn();
const openNewThread = vi.hoisted(() => vi.fn());

vi.mock("@/lib/store/appStore", () => ({
  getState: () => appState,
  getClient: () => ({ request }),
  openNewThread,
}));

const toasts = vi.hoisted(() => ({
  pushToast: vi.fn(),
  progressToast: vi.fn(),
  dismissToast: vi.fn(),
}));
vi.mock("@/lib/toast", () => toasts);

const projects = vi.hoisted(() => ({ rememberProject: vi.fn() }));
vi.mock("./store", () => ({
  rememberProject: projects.rememberProject,
  getProjectsState: () => ({ home: "/home/me" }),
  shortPath: (path: string, home?: string | null) =>
    home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path,
}));

import {
  addedProject,
  beginAddThenThread,
  clearPendingAdd,
  pendingAdd,
} from "../newThread/continueAfterAdd";
import {
  applyClone,
  cancelClone,
  cloneDialogShown,
  cloneProgressText,
  formatBytes,
  getCloneState,
  loadClones,
  resetCloneStoreForTests,
  saveManagedRoot,
  startClone,
} from "./cloneStore";

function clone(patch: Partial<ProjectClone> = {}): ProjectClone {
  return {
    clone_id: "cln_1",
    host: "host_box",
    url: "https://github.com/acme/api.git",
    path: "/home/me/h4rn/api",
    state: "running",
    stage: "connecting",
    stage_percent: null,
    percent: null,
    received_bytes: null,
    bytes_per_second: null,
    stalled: false,
    error: null,
    project: null,
    reused: false,
    started_at: "2026-12-01T00:00:00Z",
    finished_at: null,
    ...patch,
  };
}

const project = {
  id: "prj_1",
  host: "host_box",
  path: "/home/me/h4rn/api",
  name: "api",
  created_at: "2026-12-01T00:00:00Z",
  git: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  appState.ui.addProjectOpen = false;
  resetCloneStoreForTests();
  clearPendingAdd();
});

describe("clone progress words", () => {
  it("formats sizes in binary units without trailing zeros", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(26_214_400)).toBe("25 MB");
    expect(formatBytes(1_288_490_189)).toBe("1.2 GB");
    expect(formatBytes(157_286_400)).toBe("150 MB");
  });

  it("names the stage, then the amounts", () => {
    expect(cloneProgressText(clone())).toBe("Connecting");
    expect(
      cloneProgressText(
        clone({
          stage: "receiving",
          stage_percent: 12,
          percent: 9,
          received_bytes: 157_286_400,
          bytes_per_second: 26_214_400,
        }),
      ),
    ).toBe("Receiving objects · 150 MB received · 25 MB/s");
    expect(cloneProgressText(clone({ stage: "counting", stage_percent: 38 }))).toBe(
      "Counting objects · 38%",
    );
    // A quiet server before the download reads as waiting, not stalled.
    expect(cloneProgressText(clone({ stage: "counting", stalled: true }))).toBe(
      "Waiting for the server",
    );
    // A stalled download drops its last speed, which is no longer true.
    expect(
      cloneProgressText(
        clone({
          stage: "receiving",
          stage_percent: 40,
          received_bytes: 157_286_400,
          bytes_per_second: 26_214_400,
          stalled: true,
        }),
      ),
    ).toBe("Receiving objects · 150 MB received · No data for a while");
  });
});

describe("background clones", () => {
  it("starts a clone into the managed folder and watches it", async () => {
    request.mockResolvedValueOnce({ type: "project_clone", clone: clone() });
    const result = await startClone({ url: " acme/api ", parent: null, folder: "  " });
    expect(request).toHaveBeenCalledWith({
      type: "start_project_clone",
      host: "host_box",
      url: "acme/api",
      parent: null,
      folder: null,
      name: null,
    });
    expect(result).toEqual({ clone: clone() });
    expect(getCloneState().watching).toBe("cln_1");
  });

  it("words a refused start", async () => {
    request.mockRejectedValueOnce(
      new H4rnRequestError({
        code: "invalid_request",
        message: "“x” is not a repository URL",
        hint: "Paste an HTTPS or SSH clone URL, or type owner/repo for GitHub.",
      }),
    );
    const result = await startClone({ url: "x", parent: null, folder: null });
    expect("error" in result && result.error).toContain("not a repository URL");
  });

  it("shows a running clone in a toast with Cancel while the dialog is closed", async () => {
    applyClone(clone({ stage: "receiving", stage_percent: 5, percent: 4 }));
    expect(toasts.progressToast).toHaveBeenCalledTimes(1);
    const [, input] = toasts.progressToast.mock.calls[0] ?? [];
    expect(input.title).toBe("Cloning api");
    // The toast has no bar, so it carries the whole clone's percent.
    expect(input.description).toBe("Receiving objects · 4%");
    request.mockResolvedValueOnce({
      type: "project_clone",
      clone: clone({ state: "cancelled" }),
    });
    input.action.onClick();
    await vi.waitFor(() => expect(getCloneState().clones.cln_1?.state).toBe("cancelled"));
    expect(request).toHaveBeenCalledWith({
      type: "cancel_project_clone",
      host: "host_box",
      clone_id: "cln_1",
    });
    expect(toasts.dismissToast).toHaveBeenCalled();
    expect(toasts.pushToast).not.toHaveBeenCalled();
  });

  it("keeps the toast away while the dialog shows the clone", () => {
    appState.ui.addProjectOpen = true;
    resetCloneStoreForTests({ watching: "cln_1" });
    applyClone(clone({ stage: "receiving", stage_percent: 5 }));
    expect(toasts.progressToast).not.toHaveBeenCalled();
    // Closing the dialog hands the clone to a toast.
    appState.ui.addProjectOpen = false;
    cloneDialogShown(false);
    expect(toasts.progressToast).toHaveBeenCalledTimes(1);
  });

  it("registers the project and says where it went once", () => {
    applyClone(clone({ state: "done", percent: 100, project }));
    applyClone(clone({ state: "done", percent: 100, project }));
    expect(projects.rememberProject).toHaveBeenCalledWith(project);
    expect(toasts.pushToast).toHaveBeenCalledTimes(1);
    expect(toasts.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Added api.",
        description: "~/h4rn/api is in the sidebar, ready for its first thread.",
        variant: "success",
      }),
    );
  });

  it("offers Start a thread when a clone for a new thread finishes in the background", async () => {
    // "Add project…" from the new-thread chooser, then the clone is sent to
    // the background: the draft must not open by itself minutes later.
    beginAddThenThread([]);
    appState.ui.addProjectOpen = true;
    request.mockResolvedValueOnce({ type: "project_clone", clone: clone() });
    await startClone({ url: "acme/api", parent: null, folder: null });
    appState.ui.addProjectOpen = false;
    clearPendingAdd();
    applyClone(clone({ state: "done", percent: 100, project }));
    const [input] = toasts.pushToast.mock.calls.at(-1) ?? [];
    expect(input.action.label).toBe("Start a thread");
    expect(openNewThread).not.toHaveBeenCalled();
    input.action.onClick();
    expect(openNewThread).toHaveBeenCalledWith({ host: "host_box", workspace: project.path });
  });

  it("offers nothing extra when the dialog still shows the finished clone", async () => {
    // The chooser continues into the draft itself; the toast only says where it went.
    beginAddThenThread([]);
    appState.ui.addProjectOpen = true;
    request.mockResolvedValueOnce({ type: "project_clone", clone: clone() });
    await startClone({ url: "acme/api", parent: null, folder: null });
    applyClone(clone({ state: "done", percent: 100, project }));
    expect(toasts.pushToast.mock.calls.at(-1)?.[0].action).toBeUndefined();
  });

  it("continues into the most recent project when the clone only reopened it", async () => {
    // The project is already listed last, so the list itself does not change
    // in a way that names it; the finished clone does.
    const before = [{ ...project, id: "prj_0", path: "/home/me/h4rn/web" }, project];
    beginAddThenThread(before);
    appState.ui.addProjectOpen = true;
    request.mockResolvedValueOnce({
      type: "project_clone",
      clone: clone({ state: "done", percent: 100, project, reused: true }),
    });
    await startClone({ url: "acme/api", parent: null, folder: null });
    const waiting = pendingAdd();
    expect(waiting && addedProject(waiting, [...before])).toEqual(project);
  });

  it("offers nothing extra for an ordinary clone", async () => {
    request.mockResolvedValueOnce({ type: "project_clone", clone: clone() });
    await startClone({ url: "acme/api", parent: null, folder: null });
    applyClone(clone({ state: "done", percent: 100, project }));
    expect(toasts.pushToast.mock.calls.at(-1)?.[0].action).toBeUndefined();
  });

  it("says when the folder already held the repository", () => {
    applyClone(clone({ state: "done", reused: true, project }));
    expect(toasts.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "~/h4rn/api already held this repository, so it was added as it is.",
      }),
    );
  });

  it("raises a failure as a toast only when the dialog is not showing it", () => {
    const error = { code: "invalid_request" as const, message: "repository not found", hint: null };
    applyClone(clone({ state: "failed", error }));
    expect(toasts.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not clone api", variant: "error" }),
    );

    vi.clearAllMocks();
    resetCloneStoreForTests({ watching: "cln_2" });
    appState.ui.addProjectOpen = true;
    applyClone(clone({ clone_id: "cln_2", state: "failed", error }));
    expect(toasts.pushToast).not.toHaveBeenCalled();
  });

  it("never steps back from an ending to a late progress frame", () => {
    applyClone(clone({ state: "cancelled" }));
    applyClone(clone({ stage: "receiving", stage_percent: 50 }));
    expect(getCloneState().clones.cln_1?.state).toBe("cancelled");
  });

  it("does not announce clones that ended before this view connected", async () => {
    request.mockResolvedValueOnce({
      type: "project_clones",
      clones: [clone({ state: "done", project }), clone({ clone_id: "cln_2" })],
    });
    await loadClones();
    expect(toasts.pushToast).not.toHaveBeenCalled();
    expect(Object.keys(getCloneState().clones)).toEqual(["cln_1", "cln_2"]);
    expect(toasts.progressToast).toHaveBeenCalledTimes(1);
  });

  it("reports a cancel that the daemon refused", async () => {
    request.mockRejectedValueOnce(
      new H4rnRequestError({ code: "not_found", message: "no clone cln_9", hint: null }),
    );
    await cancelClone("cln_9");
    expect(toasts.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not cancel the clone", variant: "error" }),
    );
  });
});

describe("the managed folder", () => {
  it("saves a folder, and an empty one as the default", async () => {
    const settings = { managed_root: "/home/me/code", default_managed_root: "/home/me/h4rn" };
    request.mockResolvedValue({ type: "project_settings", settings });
    expect(await saveManagedRoot(" ~/code ")).toBe(true);
    expect(request).toHaveBeenLastCalledWith({
      type: "set_project_settings",
      host: "host_box",
      managed_root: "~/code",
    });
    expect(getCloneState().settings).toEqual(settings);
    await saveManagedRoot("  ");
    expect(request).toHaveBeenLastCalledWith({
      type: "set_project_settings",
      host: "host_box",
      managed_root: null,
    });
  });
});
