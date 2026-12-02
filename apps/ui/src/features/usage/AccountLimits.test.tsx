// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountLimit, AccountLimitsReport, LimitWindow } from "@/gen";
import { setLocalePreference } from "@/lib/i18n";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
// Built at runtime so no address-shaped literal sits in the source.
const email = (user: string) => [user, "example.com"].join("@");

const mock = vi.hoisted(() => ({
  app: {
    connection: { status: "online" as string },
    ui: { selectedThreadId: null as string | null },
    threads: {} as Record<string, unknown>,
    localHostId: "atlas",
  },
  requests: [] as Array<{ type: string; refresh?: boolean }>,
  responses: {} as Record<string, unknown>,
  navigate: ((_route: unknown) => undefined) as (route: unknown) => unknown,
}));

vi.mock("@/lib/store/appStore", () => ({
  useApp: (selector: (state: unknown) => unknown) => selector(mock.app),
  getState: () => mock.app,
  getClient: () => ({
    request: async (body: { type: string; refresh?: boolean }) => {
      mock.requests.push(body);
      return mock.responses[body.type];
    },
  }),
  navigate: (route: unknown) => mock.navigate(route),
  applyResumeSchedule: vi.fn(),
  applyLimitObservation: vi.fn(),
}));

vi.mock("@/lib/client/frames", () => ({ onUsageFrame: () => () => undefined }));

const { UsagePage } = await import("./UsagePage");
const { resetUsageStoreForTests } = await import("./usageStore");

function limitWindow(id: string, fields: Partial<LimitWindow>): LimitWindow {
  return {
    id,
    kind: "session",
    label: null,
    used_percent: null,
    used: null,
    limit: null,
    unit: null,
    window_minutes: null,
    resets_at: null,
    observed: false,
    observed_at: null,
    ...fields,
  };
}

function account(fields: Partial<AccountLimit> & Pick<AccountLimit, "id">): AccountLimit {
  return {
    provider: "claude",
    harness: null,
    label: null,
    plan: null,
    state: "ok",
    detail: null,
    windows: [],
    cooling_until: null,
    reset_credits: null,
    identity: null,
    detail_code: null,
    machines: [],
    also_in: [],
    checked_at: at(-2 * MIN),
    ...fields,
  };
}

const report: AccountLimitsReport = {
  checked_at: at(-2 * MIN),
  remote_state: null,
  sources: [
    {
      id: "local",
      kind: "local",
      label: "",
      harnesses: ["claude_code", "codex"],
      state: "ok",
      detail: null,
      checked_at: at(-2 * MIN),
      machine: null,
      hub: null,
      stale: false,
      accounts: [
        account({
          id: "codex",
          provider: "codex",
          harness: "codex",
          label: email("dev"),
          plan: "Plus",
          reset_credits: 2,
          windows: [
            limitWindow("five_hour", {
              used_percent: 38,
              window_minutes: 300,
              resets_at: at(2 * HOUR + 14 * MIN),
            }),
            limitWindow("seven_day:opus", {
              kind: "weekly",
              label: "Opus",
              used_percent: 100,
              window_minutes: 10_080,
            }),
          ],
        }),
        account({
          id: "claude-code",
          harness: "claude_code",
          state: "no_plan_limits",
          detail: "signed in with ANTHROPIC_AUTH_TOKEN",
        }),
      ],
    },
    {
      id: "home",
      kind: "proxy",
      label: "home",
      harnesses: ["opencode"],
      state: "ok",
      detail: null,
      checked_at: at(-2 * MIN),
      machine: null,
      hub: null,
      stale: false,
      accounts: [
        account({
          id: "4",
          harness: "claude_code",
          label: email("side"),
          plan: "Pro",
          cooling_until: "2026-03-10T12:47:00Z",
          windows: [limitWindow("five_hour", { used_percent: 92, window_minutes: 300 })],
        }),
        account({
          id: "5",
          provider: "codex",
          harness: "codex",
          label: email("ci"),
          windows: [
            limitWindow("primary", {
              used_percent: 22,
              window_minutes: 480,
              observed: true,
              observed_at: at(-12 * MIN),
            }),
          ],
        }),
        account({
          id: "6",
          provider: "synthetic",
          label: "synthetic-main",
          windows: [
            limitWindow("credits:weekly", {
              kind: "credits",
              label: "Weekly credits",
              used: 7.6,
              limit: 20,
              unit: "USD",
            }),
          ],
        }),
        account({ id: "7", label: email("old"), state: "disabled" }),
      ],
    },
    {
      id: "lab",
      kind: "proxy",
      label: "lab",
      harnesses: [],
      state: "management_key_missing",
      detail: null,
      checked_at: at(-2 * MIN),
      machine: null,
      hub: null,
      stale: false,
      accounts: [],
    },
    {
      id: "far",
      kind: "proxy",
      label: "far",
      harnesses: ["antigravity"],
      state: "unreachable",
      detail: "connection refused",
      checked_at: at(-2 * MIN),
      machine: null,
      hub: null,
      stale: false,
      accounts: [],
    },
  ],
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mock.requests = [];
  mock.navigate = vi.fn();
  mock.responses = {
    get_usage: { type: "usage_report", report: null },
    get_limits: { type: "limits", report: { limits: [] } },
    list_resets: { type: "resets", resets: { schedules: [], history: [] } },
    get_account_limits: { type: "account_limits", report },
  };
  resetUsageStoreForTests();
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await act(() => setLocalePreference("en"));
});

async function openLimits() {
  render(<UsagePage />);
  await act(async () => {
    fireEvent.click(screen.getByRole("radio", { name: "Limits" }));
  });
  await screen.findByRole("heading", { name: "This machine" });
}

function section(name: string): HTMLElement {
  const heading = screen.getByRole("heading", { name });
  const element = heading.closest("section");
  if (!element) throw new Error(`no section for ${name}`);
  return element;
}

describe("the Limits view", () => {
  it("swaps the period pickers for a reading of every account", async () => {
    render(<UsagePage />);
    expect(screen.getByRole("radiogroup", { name: "Range" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Limits" }));
    });
    await screen.findByRole("heading", { name: "This machine" });
    expect(screen.queryByRole("radiogroup", { name: "Range" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Limits", checked: true })).toBeTruthy();
    expect(screen.getByText("Checked 2 minutes ago")).toBeTruthy();
    expect(mock.requests).toContainEqual({ type: "get_account_limits", refresh: false });

    fireEvent.click(screen.getByRole("button", { name: "Refresh limits" }));
    expect(mock.requests).toContainEqual({ type: "get_account_limits", refresh: true });
  });

  it("shows what is left on each local account", async () => {
    await openLimits();
    const local = section("This machine");
    expect(within(local).getByText("Claude Code, Codex")).toBeTruthy();
    expect(within(local).getByText("Codex")).toBeTruthy();
    expect(within(local).getByText("Plus")).toBeTruthy();
    expect(within(local).getByText("2 reset credits")).toBeTruthy();
    expect(within(local).getByText("62% left")).toBeTruthy();
    expect(within(local).getByText("Resets in 2h 14m")).toBeTruthy();
    expect(
      within(local).getByRole("img", { name: "5-hour: 62% left, resets in 2h 14m" }),
    ).toBeTruthy();
    // An exhausted window reads red and says so in words.
    const opus = within(local).getByText("0% left");
    expect(opus.className).toContain("q-danger");
    expect(within(local).getByText("Weekly · Opus")).toBeTruthy();
    // An API-key login is not an error: it has no plan limits.
    expect(within(local).getByText("No plan limits — billed per use")).toBeTruthy();
  });

  it("names a proxy's cooldowns, passive readings, credits and disabled credentials", async () => {
    await openLimits();
    const home = section("home");
    expect(home.querySelector(".aside")?.textContent).toBe("CLIProxyAPI·OpenCode");
    expect(within(home).getByText(/^Cooling down until /)).toBeTruthy();
    expect(within(home).getByText("8% left").className).toContain("q-warn");
    expect(within(home).getByText("8-hour")).toBeTruthy();
    expect(within(home).getByText("as of 12 minutes ago")).toBeTruthy();
    expect(within(home).getByText("Synthetic")).toBeTruthy();
    expect(within(home).getByText("$12.40 of $20 left")).toBeTruthy();
    expect(within(home).getByText("Disabled")).toBeTruthy();
  });

  it("says why a proxy could not be read and where to fix it", async () => {
    await openLimits();
    const lab = section("lab");
    expect(lab.querySelector(".aside")?.textContent).toBe("CLIProxyAPI·No harness routes here");
    expect(
      within(lab).getByText("Add the management key to read this proxy's accounts."),
    ).toBeTruthy();
    fireEvent.click(within(lab).getByRole("button", { name: "Open CLIProxyAPI settings" }));
    expect(mock.navigate).toHaveBeenCalledWith({
      kind: "placeholder",
      surface: "settings",
      path: "/settings/providers",
    });

    const far = section("far");
    expect(within(far).getByText("Couldn't reach this proxy.")).toBeTruthy();
    expect(within(far).queryByRole("button")).toBeNull();
  });

  it("says when there are no accounts to show", async () => {
    mock.responses.get_account_limits = {
      type: "account_limits",
      report: { sources: [], checked_at: at(0), remote_state: null },
    };
    render(<UsagePage />);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Limits" }));
    });
    expect(await screen.findByText("No accounts to show")).toBeTruthy();
  });

  it("words the accounts in Japanese", async () => {
    await act(() => setLocalePreference("ja"));
    render(<UsagePage />);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "上限" }));
    });
    await screen.findByRole("heading", { name: "このマシン" });
    expect(screen.getByText("残り 62%")).toBeTruthy();
    expect(screen.getByText("あと 2時間14分 でリセット")).toBeTruthy();
    expect(screen.getByText("リセットクレジット 2 件")).toBeTruthy();
    expect(screen.getByText("週次 · Opus")).toBeTruthy();
  });
});
