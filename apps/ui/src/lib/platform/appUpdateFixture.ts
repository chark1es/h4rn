/**
 * A stand-in for the shell updater, loaded only in development builds with
 * `?mock=1&appupdate=1` (see `wantsUpdateFixture`). It walks through the real
 * flow — background download, ready, restart — so screenshots and manual
 * checks can see every state. The running version is this package's own; the
 * offered one is the next minor, so nothing here pins a release number.
 */

import packageInfo from "../../../package.json";

import type { AppUpdateBridge, AppUpdateState } from "./appUpdate";

function nextMinor(version: string): string {
  const [major = "0", minor = "0"] = version.split(".");
  return `${major}.${Number(minor) + 1}.0`;
}

export function fixtureBridge(): AppUpdateBridge {
  const current = packageInfo.version;
  const offered = nextMinor(current);
  let state: AppUpdateState = {
    enabled: true,
    status: "available",
    currentVersion: current,
    availableVersion: offered,
    downloadedVersion: null,
    releaseNotes: "Updates stop the local daemon before installing.\nRestart when you are ready.",
    downloadPercent: null,
    checkedAt: Date.now(),
    message: null,
    errorContext: null,
    canRetry: false,
    autoCheck: true,
    notAppliedVersion: null,
    revision: 0,
  };
  const listeners = new Set<(value: AppUpdateState) => void>();
  const set = (next: Partial<AppUpdateState>) => {
    state = { ...state, ...next, revision: state.revision + 1 };
    for (const listener of listeners) listener(state);
  };
  const download = async () => {
    for (const percent of [0, 18, 42, 67, 91]) {
      set({ status: "downloading", downloadPercent: percent });
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
    set({
      status: "downloaded",
      downloadedVersion: offered,
      downloadPercent: 100,
      canRetry: true,
    });
    return state;
  };
  setTimeout(() => void download(), 600);
  return {
    state: async () => state,
    check: async () => {
      set({ checkedAt: Date.now() });
      return state;
    },
    download,
    install: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      // A fixture cannot relaunch the app, so it reports a failed install.
      set({ errorContext: "install" });
      return state;
    },
    setAuto: async (enabled) => {
      set({ autoCheck: enabled });
      return state;
    },
    onState: async (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
