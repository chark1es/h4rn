import { afterEach, describe, expect, it } from "vitest";

import { setLocalePreference } from "@/lib/i18n";
import type { AppUpdateState } from "@/lib/platform/appUpdate";

import { aboutStatus } from "./AboutSettings";

function state(overrides: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    enabled: true,
    status: "downloaded",
    currentVersion: "1.0.0",
    availableVersion: "1.1.0",
    downloadedVersion: "1.1.0",
    releaseNotes: null,
    downloadPercent: 100,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: true,
    autoCheck: true,
    notAppliedVersion: null,
    revision: 0,
    ...overrides,
  };
}

afterEach(async () => {
  await setLocalePreference("en");
});

describe("aboutStatus", () => {
  it("says a download is ready", async () => {
    await setLocalePreference("en");
    expect(aboutStatus(state(), null)).toBe("h4rn 1.1.0 is downloaded and ready to install");
  });

  it("names the newer release that did not download while the older one stays ready", async () => {
    await setLocalePreference("en");
    expect(aboutStatus(state({ availableVersion: "1.2.0", errorContext: "download" }), null)).toBe(
      "h4rn 1.2.0 did not download",
    );
  });
});
