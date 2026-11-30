/**
 * What the update pill and Settings → About show for a shell state. Pure, so
 * every state is tested without a shell.
 */

import type { AppUpdateState } from "@/lib/platform/appUpdate";

/** The version waiting for a restart, when one is downloaded. */
export function readyVersion(state: AppUpdateState): string | null {
  if (!state.downloadedVersion) return null;
  // A check re-runs with the download kept; it is still ready meanwhile.
  return state.status === "downloaded" || state.status === "checking"
    ? state.downloadedVersion
    : null;
}

export type UpdatePill =
  | { kind: "hidden" }
  | { kind: "downloading"; version: string | null; percent: number | null }
  /** Downloaded; `notApplied` when the last restart into it did not take. */
  | { kind: "ready"; version: string; notApplied: boolean }
  | { kind: "available"; version: string }
  | { kind: "download-failed"; version: string }
  | { kind: "install-failed"; version: string }
  | { kind: "restarting"; version: string };

/**
 * The pill only appears when there is something to do or watch. A failed
 * background check stays out of the sidebar: Settings → About reports it.
 */
export function updatePill(
  state: AppUpdateState | null,
  pending: "check" | "download" | "install" | null = null,
): UpdatePill {
  if (!state?.enabled) return { kind: "hidden" };
  const ready = readyVersion(state);
  if (ready && pending === "install") return { kind: "restarting", version: ready };
  if (ready && state.errorContext === "install") return { kind: "install-failed", version: ready };
  if (ready) {
    return { kind: "ready", version: ready, notApplied: state.notAppliedVersion === ready };
  }
  if (state.status === "downloading") {
    return {
      kind: "downloading",
      version: state.availableVersion,
      percent: state.downloadPercent,
    };
  }
  if (state.availableVersion && state.errorContext === "download") {
    return { kind: "download-failed", version: state.availableVersion };
  }
  if (state.status === "available" && state.availableVersion) {
    return { kind: "available", version: state.availableVersion };
  }
  return { kind: "hidden" };
}

/** Whether "Check for updates" can run now. */
export function canCheck(
  state: AppUpdateState | null,
  pending: "check" | "download" | "install" | null,
): boolean {
  if (!state?.enabled || pending) return false;
  return state.status !== "checking" && state.status !== "downloading";
}
