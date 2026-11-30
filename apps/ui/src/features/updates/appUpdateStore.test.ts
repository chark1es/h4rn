import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppUpdateBridge, AppUpdateState } from "@/lib/platform/appUpdate";

const pushToast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/toast", () => ({ pushToast }));

/** What the restart check reads from the app store: the local daemon's threads. */
const appThreads = vi.hoisted(() => ({
  current: {} as Record<string, { active_turn_id?: string }>,
  status: "online",
  loading: false,
}));
vi.mock("@/lib/store/appStore", () => ({
  getState: () => ({
    threads: appThreads.current,
    connection: { status: appThreads.status },
    loadingThreads: appThreads.loading,
  }),
}));

/** How the page connects: the desktop shell's loopback daemon unless a test switches. */
const boot = vi.hoisted(() => ({ remote: false }));
vi.mock("@/lib/client/config", () => ({
  DEFAULT_WS_URL: "ws://127.0.0.1:47800/ws",
  readBootConfig: () => ({
    daemonUrl: boot.remote ? null : "ws://127.0.0.1:47800/ws",
    remote: boot.remote,
    secure: boot.remote,
  }),
}));

/** The bridge `startAppUpdates` finds in the shell. */
const platformBridge = vi.hoisted(() => ({ current: null as AppUpdateBridge | null }));
vi.mock("@/lib/platform/appUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform/appUpdate")>()),
  appUpdateBridge: async () => platformBridge.current,
}));

import {
  applyUpdateState,
  checkForAppUpdates,
  connectAppUpdateBridgeForTests,
  getAppUpdateView,
  localRunningThreadCount,
  requestAppRestart,
  resetAppUpdateStoreForTests,
  setRestartConfirming,
  startAppUpdates,
} from "./appUpdateStore";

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

const downloaded = state({
  status: "downloaded",
  availableVersion: "1.1.0",
  downloadedVersion: "1.1.0",
  downloadPercent: 100,
  canRetry: true,
});

function bridge(overrides: Partial<AppUpdateBridge> = {}): AppUpdateBridge {
  return {
    state: vi.fn(async () => state()),
    check: vi.fn(async () => state({ status: "up-to-date" })),
    download: vi.fn(async () => state()),
    install: vi.fn(async () => downloaded),
    setAuto: vi.fn(async () => state()),
    onState: vi.fn(async () => () => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  resetAppUpdateStoreForTests();
  pushToast.mockClear();
});

afterEach(() => {
  appThreads.current = {};
  appThreads.status = "online";
  appThreads.loading = false;
  platformBridge.current = null;
  boot.remote = false;
});

describe("app update store", () => {
  it("announces a finished download once, with a Restart action", () => {
    connectAppUpdateBridgeForTests(bridge());
    applyUpdateState(state({ status: "downloading", availableVersion: "1.1.0" }));
    expect(pushToast).not.toHaveBeenCalled();

    applyUpdateState(downloaded);
    expect(pushToast).toHaveBeenCalledTimes(1);
    const toast = pushToast.mock.calls[0]?.[0];
    expect(toast.title).toBe("h4rn 1.1.0 is ready");
    expect(toast.action.label).toBe("Restart");

    // A later check that keeps the download does not announce it again.
    applyUpdateState({ ...downloaded, status: "checking" });
    applyUpdateState(downloaded);
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it("never announces on web, where nothing is connected", () => {
    applyUpdateState(downloaded);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("restarts straight away when no turn is running", async () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(downloaded);
    requestAppRestart();
    await vi.waitFor(() => expect(active.install).toHaveBeenCalledWith("1.1.0"));
    expect(getAppUpdateView().confirming).toBe(false);
  });

  it("asks first while a turn is running", () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(downloaded);
    appThreads.current = { thr_idle: {}, thr_running: { active_turn_id: "turn_1" } };

    requestAppRestart();
    expect(getAppUpdateView().confirming).toBe(true);
    expect(active.install).not.toHaveBeenCalled();
  });

  it("asks first while another, idle machine is on screen", () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(downloaded);
    // The page now shows a remote machine with nothing running; the turn on
    // this computer is out of sight, but the update still stops it.
    appThreads.current = { thr_remote_idle: {} };
    boot.remote = true;

    expect(localRunningThreadCount()).toBeNull();
    requestAppRestart();
    expect(getAppUpdateView().confirming).toBe(true);
    expect(active.install).not.toHaveBeenCalled();
  });

  it("asks when the local daemon's turns are not known yet", () => {
    const active = bridge();
    connectAppUpdateBridgeForTests(active);
    applyUpdateState(downloaded);

    appThreads.status = "connecting";
    expect(localRunningThreadCount()).toBeNull();
    requestAppRestart();
    expect(getAppUpdateView().confirming).toBe(true);

    setRestartConfirming(false);
    appThreads.status = "online";
    appThreads.loading = true;
    expect(localRunningThreadCount()).toBeNull();
    requestAppRestart();
    expect(getAppUpdateView().confirming).toBe(true);
    expect(active.install).not.toHaveBeenCalled();
  });

  it("runs one action at a time", async () => {
    let finish: (value: AppUpdateState) => void = () => undefined;
    const active = bridge({
      check: vi.fn(
        () =>
          new Promise<AppUpdateState>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    connectAppUpdateBridgeForTests(active);
    const first = checkForAppUpdates();
    expect(getAppUpdateView().pending).toBe("check");
    void checkForAppUpdates();
    expect(active.check).toHaveBeenCalledTimes(1);
    finish(state({ status: "up-to-date" }));
    await first;
    expect(getAppUpdateView().pending).toBeNull();
    expect(getAppUpdateView().update?.status).toBe("up-to-date");
  });

  it("keeps a newer event when an older command reply lands after it", async () => {
    // A manual check replies `available`, but the download it started has
    // already reported `downloaded` through an event.
    let reply: (value: AppUpdateState) => void = () => undefined;
    const active = bridge({
      check: vi.fn(
        () =>
          new Promise<AppUpdateState>((resolve) => {
            reply = resolve;
          }),
      ),
    });
    connectAppUpdateBridgeForTests(active);
    const checking = checkForAppUpdates();
    applyUpdateState({ ...downloaded, revision: 5 });
    reply(state({ status: "available", availableVersion: "1.1.0", revision: 3 }));
    await checking;
    expect(getAppUpdateView().update?.status).toBe("downloaded");
    expect(getAppUpdateView().update?.revision).toBe(5);
  });

  it("drops an older event and accepts the same or a newer revision", () => {
    applyUpdateState(state({ status: "checking", revision: 4 }));
    applyUpdateState(state({ status: "idle", revision: 2 }));
    expect(getAppUpdateView().update?.status).toBe("checking");
    applyUpdateState(state({ status: "up-to-date", revision: 4 }));
    expect(getAppUpdateView().update?.status).toBe("up-to-date");
    applyUpdateState(state({ status: "available", availableVersion: "1.1.0", revision: 6 }));
    expect(getAppUpdateView().update?.status).toBe("available");
  });

  it("keeps a state the shell emits while startup is still fetching one", async () => {
    // The listener has to be in place before the snapshot is asked for:
    // a download finishing in between would otherwise never reach the view.
    let emit: (value: AppUpdateState) => void = () => undefined;
    let reply: (value: AppUpdateState) => void = () => undefined;
    platformBridge.current = bridge({
      onState: vi.fn(async (listener: (value: AppUpdateState) => void) => {
        emit = listener;
        return () => undefined;
      }),
      setAuto: vi.fn(
        () =>
          new Promise<AppUpdateState>((resolve) => {
            reply = resolve;
          }),
      ),
    });
    const starting = startAppUpdates();
    await vi.waitFor(() => expect(platformBridge.current?.setAuto).toHaveBeenCalled());
    emit({ ...downloaded, revision: 5 });
    reply(state({ status: "downloading", availableVersion: "1.1.0", revision: 3 }));
    await starting;
    const view = getAppUpdateView();
    expect(view.supported).toBe(true);
    expect(view.update?.status).toBe("downloaded");
    expect(view.update?.revision).toBe(5);
    // Ready before the page was connected: not announced as news.
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("stops listening when the shell has no updater commands", async () => {
    const unlisten = vi.fn();
    platformBridge.current = bridge({
      onState: vi.fn(async () => unlisten),
      setAuto: vi.fn(async () => {
        throw new Error("unknown command");
      }),
    });
    await startAppUpdates();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(getAppUpdateView().supported).toBe(false);
  });
});
