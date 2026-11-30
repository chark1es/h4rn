import { describe, expect, it } from "vitest";

import type { AppUpdateState } from "@/lib/platform/appUpdate";

import { canCheck, notAppliedVersion, readyVersion, updatePill } from "./appUpdateLogic";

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
});

describe("updatePill", () => {
  it("stays hidden with nothing to do, when disabled, and after a failed check", () => {
    expect(updatePill(null)).toEqual({ kind: "hidden" });
    expect(updatePill(state())).toEqual({ kind: "hidden" });
    expect(updatePill(state({ status: "up-to-date" }))).toEqual({ kind: "hidden" });
    expect(updatePill(state({ enabled: false, status: "disabled" }))).toEqual({ kind: "hidden" });
    expect(updatePill(state({ status: "error", errorContext: "check" }))).toEqual({
      kind: "hidden",
    });
  });

  it("shows download progress, with or without a size", () => {
    expect(
      updatePill(state({ status: "downloading", availableVersion: "1.1.0", downloadPercent: 42 })),
    ).toEqual({ kind: "downloading", version: "1.1.0", percent: 42 });
    expect(updatePill(state({ status: "downloading", availableVersion: "1.1.0" }))).toEqual({
      kind: "downloading",
      version: "1.1.0",
      percent: null,
    });
  });

  it("offers the restart once downloaded, also while a check re-runs", () => {
    expect(updatePill(ready)).toEqual({ kind: "ready", version: "1.1.0", notApplied: false });
    expect(updatePill({ ...ready, status: "checking" })).toEqual({
      kind: "ready",
      version: "1.1.0",
      notApplied: false,
    });
    expect(readyVersion({ ...ready, status: "checking" })).toBe("1.1.0");
  });

  it("says when the last restart did not apply the update", () => {
    expect(updatePill({ ...ready, notAppliedVersion: "1.1.0" })).toEqual({
      kind: "ready",
      version: "1.1.0",
      notApplied: true,
    });
  });

  it("reports an update that did not install from startup, before any check", () => {
    const relaunched = state({ notAppliedVersion: "1.1.0" });
    expect(updatePill(relaunched)).toEqual({ kind: "not-applied", version: "1.1.0" });
    // Offline relaunch: the check failed, the record was read anyway.
    expect(
      updatePill({ ...relaunched, status: "error", errorContext: "check", message: "x" }),
    ).toEqual({ kind: "not-applied", version: "1.1.0" });
    // Automatic checks off: nothing ran at all.
    expect(updatePill({ ...relaunched, autoCheck: false })).toEqual({
      kind: "not-applied",
      version: "1.1.0",
    });
    expect(updatePill({ ...relaunched, status: "checking" })).toEqual({
      kind: "not-applied",
      version: "1.1.0",
    });
  });

  it("follows the retry through the download to Restart to update", () => {
    const retrying = state({
      notAppliedVersion: "1.1.0",
      status: "downloading",
      availableVersion: "1.1.0",
      downloadPercent: 10,
    });
    expect(updatePill(retrying)).toEqual({ kind: "downloading", version: "1.1.0", percent: 10 });
    expect(updatePill({ ...ready, notAppliedVersion: "1.1.0" })).toEqual({
      kind: "ready",
      version: "1.1.0",
      notApplied: true,
    });
  });

  it("drops the not-installed notice once it is cleared or superseded", () => {
    expect(updatePill(state({ notAppliedVersion: null }))).toEqual({ kind: "hidden" });
    // A newer release is offered instead.
    const newer = state({
      notAppliedVersion: "1.1.0",
      status: "available",
      availableVersion: "1.2.0",
    });
    expect(updatePill(newer)).toEqual({ kind: "available", version: "1.2.0" });
    expect(notAppliedVersion(newer)).toBeNull();
    expect(
      updatePill({
        ...ready,
        availableVersion: "1.2.0",
        downloadedVersion: "1.2.0",
        notAppliedVersion: "1.1.0",
      }),
    ).toEqual({ kind: "ready", version: "1.2.0", notApplied: false });
  });

  it("names each failure so it can be retried", () => {
    expect(
      updatePill(
        state({ status: "available", availableVersion: "1.1.0", errorContext: "download" }),
      ),
    ).toEqual({ kind: "download-failed", version: "1.1.0" });
    expect(updatePill({ ...ready, errorContext: "install" })).toEqual({
      kind: "install-failed",
      version: "1.1.0",
    });
  });

  it("keeps the older download ready when a newer one did not download", () => {
    const kept = {
      ...ready,
      availableVersion: "1.2.0",
      errorContext: "download" as const,
      message: "The update did not download.",
    };
    expect(updatePill(kept)).toEqual({ kind: "ready", version: "1.1.0", notApplied: false });
    expect(updatePill({ ...kept, status: "downloading" as const })).toEqual({
      kind: "downloading",
      version: "1.2.0",
      percent: 100,
    });
  });

  it("shows restarting while the install runs", () => {
    expect(updatePill(ready, "install")).toEqual({ kind: "restarting", version: "1.1.0" });
  });

  it("offers a download when one did not start on its own", () => {
    expect(updatePill(state({ status: "available", availableVersion: "1.1.0" }))).toEqual({
      kind: "available",
      version: "1.1.0",
    });
  });
});

describe("canCheck", () => {
  it("refuses while checking, downloading or busy", () => {
    expect(canCheck(state(), null)).toBe(true);
    expect(canCheck(state({ status: "checking" }), null)).toBe(false);
    expect(canCheck(state({ status: "downloading" }), null)).toBe(false);
    expect(canCheck(state(), "install")).toBe(false);
    expect(canCheck(state({ enabled: false }), null)).toBe(false);
  });
});
