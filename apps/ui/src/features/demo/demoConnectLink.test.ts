// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

describe("a ?connect=demo.example.com link", () => {
  it("starts the demo without ever putting the demo URL in the relay field", async () => {
    window.history.replaceState({}, "", "/?connect=https%3A%2F%2Fdemo.example.com%2F");
    const fetchSpy = vi.fn(() => Promise.reject(new Error("no network")));
    vi.stubGlobal("fetch", fetchSpy);

    const demo = await import("./demoMode");
    const restart = vi.spyOn(demo.demoNavigation, "restart").mockImplementation(() => undefined);
    const remote = await import("@/features/remote/remoteStore");

    // The sign-in form can render before `initializeRemote` runs; it must see
    // a real relay, not the switch.
    expect(remote.getRemoteState().connectUrl).toBe(remote.DEFAULT_CONNECT_URL);

    remote.initializeRemote();
    expect(restart).toHaveBeenCalledTimes(1);
    demo.settleDemoStorage();
    expect(demo.isDemoMode()).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
