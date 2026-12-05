// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEMO_CONNECT_URL,
  demoNavigation,
  enterDemoMode,
  exitDemoMode,
  isDemoConnectUrl,
  isDemoMode,
  settleDemoStorage,
  takeDemoReturnUrl,
} from "./demoMode";

let restart: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  restart = vi.spyOn(demoNavigation, "restart").mockImplementation(() => undefined);
});

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("the demo relay URL", () => {
  it.each([
    "demo.example.com",
    "https://demo.example.com",
    "https://demo.example.com/",
    "https://demo.example.com///",
    "demo.example.com/",
    "http://demo.example.com",
    "DEMO.EXAMPLE.COM",
    "HTTPS://Demo.Example.Com/",
    "  https://demo.example.com  ",
  ])("starts the demo for %j", (url) => {
    expect(isDemoConnectUrl(url)).toBe(true);
  });

  it.each([
    "https://rein.spwnd.dev",
    "rein.spwnd.dev",
    "demo.example.org",
    "https://demo.example.org",
    "example.com",
    "https://example.com",
    "notdemo.example.com",
    "https://demo.example.com.attacker.dev",
    "https://demo.example.com/v1",
    "https://demo.example.com:8443",
    "wss://demo.example.com",
    "",
    "   ",
    null,
    undefined,
  ])("leaves %j a real relay", (url) => {
    expect(isDemoConnectUrl(url)).toBe(false);
  });
});

describe("entering and leaving demo mode", () => {
  it("runs the demo from the next start and puts the real storage back after it", () => {
    localStorage.setItem("rein.theme", "dark");
    localStorage.setItem("rein.remote.active", '{"machineId":"real"}');

    expect(enterDemoMode("https://relay.example.net")).toBe(true);
    expect(restart).toHaveBeenCalledTimes(1);
    // The switch takes effect on the next start, not in the page that made it.
    expect(isDemoMode()).toBe(false);

    settleDemoStorage();
    expect(isDemoMode()).toBe(true);

    // The demo writes over the real session's settings and adds its own.
    localStorage.setItem("rein.theme", "light");
    localStorage.removeItem("rein.remote.active");
    localStorage.setItem("rein.drafts.thr_a", "demo draft");

    exitDemoMode();
    expect(restart).toHaveBeenCalledTimes(2);
    settleDemoStorage();

    expect(isDemoMode()).toBe(false);
    expect(localStorage.getItem("rein.theme")).toBe("dark");
    expect(localStorage.getItem("rein.remote.active")).toBe('{"machineId":"real"}');
    expect(localStorage.getItem("rein.drafts.thr_a")).toBeNull();
    expect(localStorage.getItem("rein.demo")).toBeNull();
    expect(localStorage.length).toBe(2);
    // The relay URL typed before the demo comes back once.
    expect(takeDemoReturnUrl()).toBe("https://relay.example.net");
    expect(takeDemoReturnUrl()).toBeNull();
  });

  it("does not remember the demo URL as the relay to return to", () => {
    enterDemoMode(DEMO_CONNECT_URL);
    settleDemoStorage();
    exitDemoMode();
    settleDemoStorage();
    expect(takeDemoReturnUrl()).toBeNull();
  });

  it("forgets a switch that never started", () => {
    enterDemoMode(null);
    exitDemoMode();
    settleDemoStorage();
    expect(isDemoMode()).toBe(false);
    expect(localStorage.getItem("rein.demo")).toBeNull();
  });

  it("does nothing on a start with no switch pending", () => {
    localStorage.setItem("rein.theme", "dark");
    settleDemoStorage();
    expect(isDemoMode()).toBe(false);
    expect(localStorage.getItem("rein.theme")).toBe("dark");
    expect(localStorage.length).toBe(1);
  });

  it("ignores a damaged record", () => {
    localStorage.setItem("rein.demo", "{not json");
    settleDemoStorage();
    expect(isDemoMode()).toBe(false);
    localStorage.setItem("rein.demo", '{"phase":"sideways"}');
    expect(isDemoMode()).toBe(false);
  });
});
