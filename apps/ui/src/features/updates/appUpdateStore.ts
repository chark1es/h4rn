import { useSyncExternalStore } from "react";

import { DEFAULT_WS_URL, readBootConfig } from "@/lib/client/config";
import { i18n } from "@/lib/i18n";
import {
  type AppUpdateBridge,
  type AppUpdateState,
  appUpdateBridge,
} from "@/lib/platform/appUpdate";
import { getState as getAppState } from "@/lib/store/appStore";
import { pushToast } from "@/lib/toast";

import { readyVersion } from "./appUpdateLogic";

const AUTO_KEY = "h4rn.update.auto";

export type AppUpdateView = {
  /** The shell can update itself here (desktop only). */
  supported: boolean;
  /** The shell's last reported state. */
  update: AppUpdateState | null;
  /** A command the person started and the shell has not answered yet. */
  pending: "check" | "download" | "install" | null;
  /** The restart confirmation is open (when turns may be running here). */
  confirming: boolean;
};

const initialView: AppUpdateView = {
  supported: false,
  update: null,
  pending: null,
  confirming: false,
};

type Listener = () => void;

let view = initialView;
let bridge: AppUpdateBridge | null = null;
let started = false;
/** The download already announced with a toast, so it is announced once. */
let announced: string | null = null;
const listeners = new Set<Listener>();

function patch(next: Partial<AppUpdateView>): void {
  view = { ...view, ...next };
  for (const listener of listeners) listener();
}

export function getAppUpdateView(): AppUpdateView {
  return view;
}

export function useAppUpdate<T>(selector: (value: AppUpdateView) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => selector(view),
    () => selector(view),
  );
}

/**
 * Applies a state from the shell. The first time a download completes during
 * this session, a toast offers the restart.
 *
 * Events and command replies can arrive out of order (a manual check's reply
 * can land after the download it started already reported `downloaded`), so
 * a state older than the one shown is dropped.
 */
export function applyUpdateState(next: AppUpdateState): void {
  if (view.update && next.revision < view.update.revision) return;
  const before = view.update ? readyVersion(view.update) : null;
  patch({ update: next });
  const ready = readyVersion(next);
  if (view.supported && ready && ready !== before && ready !== announced) {
    announced = ready;
    pushToast({
      title: i18n.t("shell:update.ready", { version: ready }),
      description: i18n.t("shell:update.toastBody"),
      variant: "info",
      ttlMs: 12_000,
      action: { label: i18n.t("shell:update.toastAction"), onClick: requestAppRestart },
    });
  }
}

function readStoredAuto(): boolean {
  try {
    return window.localStorage.getItem(AUTO_KEY) !== "off";
  } catch {
    return true;
  }
}

/** Connects the store to the shell once. Does nothing on web and mobile. */
export async function startAppUpdates(): Promise<void> {
  if (started) return;
  started = true;
  const active = await appUpdateBridge();
  if (!active) return;
  let unlisten: (() => void) | null = null;
  try {
    // Listen before asking for the state, so a state the shell emits while
    // the reply is on its way is not lost. The revision orders the two: the
    // older one is dropped. No toast until `supported` is set below.
    unlisten = await active.onState(applyUpdateState);
    // The saved choice wins over the shell's default before its first check.
    const state = await active.setAuto(readStoredAuto());
    bridge = active;
    applyUpdateState(state);
    // A download that finished before this page loaded is not news.
    announced = view.update ? readyVersion(view.update) : null;
    patch({ supported: true });
  } catch {
    // A shell without the updater commands behaves like a web build.
    unlisten?.();
    bridge = null;
    patch({ supported: false, update: null });
  }
}

async function run(
  action: "check" | "download" | "install",
  call: (active: AppUpdateBridge) => Promise<AppUpdateState>,
): Promise<void> {
  if (!bridge || view.pending) return;
  patch({ pending: action });
  try {
    applyUpdateState(await call(bridge));
  } catch {
    // The shell reports its own failures in the state; a failed call leaves
    // the last state in place.
  } finally {
    patch({ pending: null });
  }
}

export function checkForAppUpdates(): Promise<void> {
  return run("check", (active) => active.check());
}

/** Retries a failed download. */
export function downloadAppUpdate(): Promise<void> {
  return run("download", (active) => active.download());
}

/** Restarts into the downloaded update without asking. */
export function installAppUpdate(): Promise<void> {
  const expected = view.update?.downloadedVersion ?? undefined;
  return run("install", (active) => active.install(expected));
}

/** The local daemon's port: the one the desktop shell starts (`h4rnd serve`). */
const LOCAL_DAEMON_PORT = "47800";

/**
 * Whether this page talks to this computer's daemon, the one the desktop
 * shell started and an update restart stops: the plain loopback socket, not a
 * remote or paired machine.
 */
function viewingLocalDaemon(): boolean {
  const config = readBootConfig();
  if (config.remote || config.secure) return false;
  try {
    const url = new URL(config.daemonUrl ?? DEFAULT_WS_URL);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return loopback && url.port === LOCAL_DAEMON_PORT;
  } catch {
    return false;
  }
}

/**
 * Threads whose turn is running on this computer's daemon, which a restart
 * stops whichever machine is on screen. `null` when that is unknown here: the
 * page shows another machine, or the local daemon is not connected or has not
 * listed its threads yet.
 */
export function localRunningThreadCount(): number | null {
  if (!viewingLocalDaemon()) return null;
  const state = getAppState();
  if (state.connection.status !== "online" || state.loadingThreads) return null;
  return Object.values(state.threads).filter((thread) => thread.active_turn_id).length;
}

/**
 * "Restart to update": asks first unless no turn is running on this
 * computer, because the restart stops the local daemon and every turn with
 * it. When that cannot be known, it asks too.
 */
export function requestAppRestart(): void {
  if (!bridge || view.pending) return;
  if (localRunningThreadCount() !== 0) {
    patch({ confirming: true });
    return;
  }
  void installAppUpdate();
}

export function setRestartConfirming(open: boolean): void {
  patch({ confirming: open });
}

export async function setAutoCheck(enabled: boolean): Promise<void> {
  if (view.update) patch({ update: { ...view.update, autoCheck: enabled } });
  try {
    window.localStorage.setItem(AUTO_KEY, enabled ? "on" : "off");
  } catch {
    // Storage can be blocked; the shell still honours this session's choice.
  }
  try {
    await bridge?.setAuto(enabled);
  } catch {
    // The toggle is advisory; the next launch re-sends it.
  }
}

/** Test hook: connect a bridge without the shell. */
export function connectAppUpdateBridgeForTests(next: AppUpdateBridge | null): void {
  bridge = next;
  started = true;
  patch({ supported: next !== null });
}

export function resetAppUpdateStoreForTests(): void {
  view = initialView;
  bridge = null;
  started = false;
  announced = null;
  for (const listener of listeners) listener();
}
