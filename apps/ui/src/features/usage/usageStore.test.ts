import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountLimitsReport, ProxyEvent, UsageReport, UsageStreamEvent } from "@/gen";

const request = vi.fn();
const applyResumeSchedule = vi.fn();
const applyLimitObservation = vi.fn();

/** The client in use; a machine switch replaces it and tells the listener. */
const clients = vi.hoisted(() => ({
  current: null as unknown,
  changed: null as ((client: unknown) => void) | null,
  /** The bound client's ready listener: a reconnect calls it. */
  ready: null as ((info: { reconnected: boolean }) => void) | null,
  onReady(listener: (info: { reconnected: boolean }) => void) {
    clients.ready = listener;
    return () => {
      if (clients.ready === listener) clients.ready = null;
    };
  },
}));

const defaultClient = { request, onReady: clients.onReady };

vi.mock("@/lib/store/appStore", () => ({
  getClient: () => clients.current ?? defaultClient,
  onClientChange: (listener: (client: unknown) => void) => {
    clients.changed = listener;
    return () => {
      clients.changed = null;
    };
  },
  getState: () => ({
    ui: { selectedThreadId: null, route: { kind: "usage" } },
    threads: {},
  }),
  applyResumeSchedule,
  applyLimitObservation,
}));

let streaming: ((event: UsageStreamEvent) => void) | null = null;
let pushed: ((report: AccountLimitsReport, source?: unknown) => void) | null = null;
let proxied: ((event: ProxyEvent) => void) | null = null;

vi.mock("@/lib/client/frames", () => ({
  onUsageFrame: (listener: (event: UsageStreamEvent) => void) => {
    streaming = listener;
    return () => {
      streaming = null;
    };
  },
  onAccountLimitsFrame: (listener: (report: AccountLimitsReport, source?: unknown) => void) => {
    pushed = listener;
    return () => {
      pushed = null;
    };
  },
  onProxyFrame: (listener: (event: ProxyEvent) => void) => {
    proxied = listener;
    return () => {
      proxied = null;
    };
  },
}));

const { clientProto, ReinRequestError } = await import("@/lib/client/errors");

const {
  ACCOUNT_LIMITS_TIMEOUT_MS,
  cancelResume,
  failOver,
  loadFailoverOptions,
  getUsageState,
  loadAccountLimits,
  loadAccountLimitsIfStale,
  loadAccountLimitsSettings,
  isNewerAccountLimits,
  setAccountLimitsInterval,
  loadLimits,
  loadUsage,
  resetUsageStoreForTests,
  resumeNow,
  setAutoResumePolicy,
  setView,
  startUsageWatch,
  usagePageOpened,
} = await import("./usageStore");

function report(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    scope: "global",
    scope_id: null,
    range: { since: null, until: null },
    group_by: "harness",
    bucket: "day",
    series_group_by: "harness",
    totals: {
      input_tokens: 10,
      output_tokens: 5,
      cached_input_tokens: 2,
      cached_creation_tokens: 0,
      cost_micros: 0,
      ttft_ms: 0,
      tps: 0,
      wall_ms: 0,
      generation_ms: 0,
      active_ms: 0,
      idle_ms: 0,
      runtime_ms: 0,
      turns: 1,
    },
    buckets: [],
    series: [],
    groups: [],
    ...overrides,
  };
}

describe("usage store requests", () => {
  beforeEach(() => {
    request.mockReset();
    applyResumeSchedule.mockReset();
    applyLimitObservation.mockReset();
    resetUsageStoreForTests();
  });

  it("asks the daemon for a stacked series in the visible range", async () => {
    request.mockResolvedValue({ type: "usage_report", report: report() });
    await loadUsage();

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "get_usage",
        scope: "global",
        group_by: "harness",
        series_group_by: "harness",
        bucket: "day",
        include_children: false,
      }),
    );
    expect(getUsageState().report?.totals.input_tokens).toBe(10);
    expect(getUsageState().reportLoading).toBe(false);
  });

  it("keeps the last report on screen when a load fails", async () => {
    request.mockResolvedValueOnce({ type: "usage_report", report: report() });
    await loadUsage();
    request.mockRejectedValueOnce(new Error("daemon went away"));
    await loadUsage();

    expect(getUsageState().report).not.toBeNull();
    expect(getUsageState().reportError?.message).toContain("daemon went away");
    expect(getUsageState().reportLoading).toBe(false);
  });

  it("stores the limits report and the policy it carries", async () => {
    request.mockResolvedValue({
      type: "limits",
      report: {
        limits: [],
        policy: {
          failover: true,
          max_wait_ms: 60_000,
          prompt: "Continue.",
          jitter_ms: 5_000,
        },
      },
    });
    await loadLimits();
    expect(getUsageState().limits?.policy.prompt).toBe("Continue.");
  });
});

describe("usage stream", () => {
  beforeEach(() => {
    request.mockReset();
    applyResumeSchedule.mockReset();
    applyLimitObservation.mockReset();
    resetUsageStoreForTests();
  });

  it("keeps one live tick per thread", () => {
    startUsageWatch();
    streaming?.({
      type: "usage_tick",
      thread_id: "thr_a",
      run_id: null,
      usage: {
        input_tokens: 12,
        output_tokens: 4,
        cached_input_tokens: 0,
        cost_micros: 0,
        duration_ms: 1_000,
        generation_ms: 1_000,
        tps: 0,
      },
      ttft_ms: 420,
      tps: 4,
      elapsed_ms: 1_000,
      tool_ms: 0,
      at: "2026-11-13T10:00:00Z",
    });
    expect(getUsageState().live.thr_a?.ttft_ms).toBe(420);
    expect(getUsageState().live.thr_a?.usage.output_tokens).toBe(4);
  });

  it("routes a limit observation through the app store", () => {
    startUsageWatch();
    const status = {
      thread_id: "thr_a",
      harness: "claude_code" as const,
      account: "atlas",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      reset_at: "2026-11-13T11:00:00Z",
      message: null,
      consumed: 90,
      limit: 100,
      observed_at: "2026-11-13T10:00:00Z",
      source: "harness" as const,
    };
    streaming?.({ type: "limit_status", status });
    expect(applyLimitObservation).toHaveBeenCalledWith(status);
  });

  it("pushes a resume schedule into the thread list", () => {
    startUsageWatch();
    const schedule = {
      schedule_id: "sched_1",
      thread_id: "thr_a",
      scheduled_at: "2026-11-13T10:00:00Z",
      resume_at: "2026-11-13T11:00:00Z",
      attempt: 0,
      state: "scheduled" as const,
      reason: "Known reset",
      prompt: "Continue.",
      mode_ceiling: null,
      failover: null,
      last_error: null,
    };
    streaming?.({ type: "schedule_changed", schedule });
    expect(applyResumeSchedule).toHaveBeenCalledWith(schedule);
  });
});

describe("auto-resume actions", () => {
  beforeEach(() => {
    request.mockReset();
    resetUsageStoreForTests();
  });

  it("sends Cancel and clears the pending marker", async () => {
    request.mockResolvedValue({ type: "resume_changed", schedule: null });
    await cancelResume("thr_a");
    expect(request).toHaveBeenCalledWith({ type: "cancel_resume", thread_id: "thr_a" });
    expect(getUsageState().pending.thr_a).toBeUndefined();
    expect(getUsageState().actionError).toBeNull();
  });

  it("sends Resume now and clears the pending marker", async () => {
    request.mockResolvedValue({ type: "resume_changed", schedule: null });
    await resumeNow("thr_a");
    expect(request).toHaveBeenCalledWith({ type: "resume_now", thread_id: "thr_a" });
    expect(getUsageState().pending.thr_a).toBeUndefined();
  });

  it("keeps the daemon's failover options per thread", async () => {
    const options = {
      thread_id: "thr_a",
      current_model: "claude-sonnet-5",
      default: { model: "claude-opus-5", account: null, reason: "same family" },
      options: [
        { model: "claude-opus-5", account: null, reason: "same family" },
        { model: "gpt-6.1-sol", account: "acct-b", reason: "other vendor" },
      ],
      unavailable: null,
    };
    request.mockResolvedValueOnce({ type: "failover_options", options });
    await loadFailoverOptions("thr_a");
    expect(request).toHaveBeenCalledWith({ type: "list_failover_options", thread_id: "thr_a" });
    expect(getUsageState().failover.thr_a).toEqual(options);
  });

  it("fails over to a chosen option, then forgets the stale options", async () => {
    request.mockResolvedValue({ type: "resume_changed", schedule: null });
    await failOver("thr_a", { model: "gpt-6.1-sol", account: "acct-b" });
    expect(request).toHaveBeenCalledWith({
      type: "fail_over",
      thread_id: "thr_a",
      model: "gpt-6.1-sol",
      account: "acct-b",
    });
    expect(getUsageState().pending.thr_a).toBeUndefined();
    expect(getUsageState().failover.thr_a).toBeUndefined();
  });

  it("lets the daemon pick when no choice is named", async () => {
    request.mockResolvedValue({ type: "resume_changed", schedule: null });
    await failOver("thr_a", null);
    expect(request).toHaveBeenCalledWith({
      type: "fail_over",
      thread_id: "thr_a",
      model: null,
      account: null,
    });
  });

  it("shows the daemon's refusal instead of throwing", async () => {
    request.mockRejectedValue(new Error("`gpt-x` is not an eligible failover"));
    await failOver("thr_a", { model: "gpt-x", account: null });
    expect(getUsageState().actionError?.message).toContain("not an eligible failover");
    expect(getUsageState().pending.thr_a).toBeUndefined();
  });

  it("reports a cancelled resume instead of throwing at the view", async () => {
    request.mockRejectedValue(new Error("the schedule already fired"));
    await cancelResume("thr_a");
    expect(getUsageState().actionError?.message).toContain("already fired");
    expect(getUsageState().pending.thr_a).toBeUndefined();
  });

  it("saves the policy and reports failure", async () => {
    request.mockResolvedValueOnce({ type: "ack" });
    const policy = {
      failover: false,
      max_wait_ms: 30 * 60_000,
      prompt: "Continue.",
      jitter_ms: 5_000,
    };
    expect(await setAutoResumePolicy(policy)).toBe(true);
    expect(request).toHaveBeenCalledWith({ type: "set_auto_resume_policy", policy });

    request.mockRejectedValueOnce(new Error("invalid policy"));
    expect(await setAutoResumePolicy(policy)).toBe(false);
    expect(getUsageState().policyError?.message).toContain("invalid policy");
  });
});

function accountLimits(label: string): AccountLimitsReport {
  return {
    checked_at: "2026-11-13T15:30:00Z",
    remote_state: null,
    share_failed: false,
    sources: [
      {
        id: "local",
        kind: "local",
        label,
        harnesses: ["codex"],
        state: "ok",
        detail: null,
        accounts: [],
        checked_at: "2026-11-13T15:30:00Z",
        machine: null,
        hub: null,
        stale: false,
      },
    ],
  };
}

describe("account limits", () => {
  beforeEach(() => {
    request.mockReset();
    resetUsageStoreForTests();
  });

  it("asks for a fresh read only when refreshing", async () => {
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("a") });
    await loadAccountLimits();
    // A cold read may take the daemon's whole backstop: the request waits
    // longer than the client's default.
    const timeout = { timeoutMs: ACCOUNT_LIMITS_TIMEOUT_MS };
    expect(ACCOUNT_LIMITS_TIMEOUT_MS).toBeGreaterThan(40_000);
    expect(request).toHaveBeenLastCalledWith(
      { type: "get_account_limits", refresh: false },
      timeout,
    );
    await loadAccountLimits(true);
    expect(request).toHaveBeenLastCalledWith(
      { type: "get_account_limits", refresh: true },
      timeout,
    );
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("a");
    expect(getUsageState().accountLimitsLoading).toBe(false);
  });

  it("marks an older daemon unsupported instead of failing", async () => {
    request.mockRejectedValue(
      new ReinRequestError(clientProto("unsupported", "accountLimitsUnsupported")),
    );
    await loadAccountLimits();
    expect(getUsageState().accountLimitsUnsupported).toBe(true);
    expect(getUsageState().accountLimitsError).toBeNull();
    expect(getUsageState().accountLimitsLoading).toBe(false);
    await loadAccountLimitsSettings();
    expect(getUsageState().accountLimitsSettingsError).toBeNull();
  });

  it("ignores an answer that arrives after a newer request's", async () => {
    let answerFirst: (value: unknown) => void = () => undefined;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerFirst = resolve;
        }),
    );
    request.mockResolvedValueOnce({ type: "account_limits", report: accountLimits("newer") });
    const first = loadAccountLimits();
    await loadAccountLimits(true);
    answerFirst({ type: "account_limits", report: accountLimits("older") });
    await first;
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("newer");
    expect(getUsageState().accountLimitsLoading).toBe(false);
  });

  it("drops a stale failure and keeps the report on screen after a newer one", async () => {
    request.mockResolvedValueOnce({ type: "account_limits", report: accountLimits("kept") });
    await loadAccountLimits();
    let failFirst: (error: Error) => void = () => undefined;
    request.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failFirst = reject;
        }),
    );
    request.mockResolvedValueOnce({ type: "account_limits", report: accountLimits("kept") });
    const stale = loadAccountLimits(true);
    await loadAccountLimits(true);
    failFirst(new Error("proxy timed out"));
    await stale;
    expect(getUsageState().accountLimitsError).toBeNull();
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("kept");
  });

  it("loads on the first switch to Limits and not again while fresh", async () => {
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("a") });
    setView("limits");
    expect(getUsageState().query.view).toBe("limits");
    await vi.waitFor(() => expect(getUsageState().accountLimits).not.toBeNull());
    expect(request).toHaveBeenCalledTimes(1);

    setView("activity");
    setView("limits");
    expect(request).toHaveBeenCalledTimes(1);

    loadAccountLimitsIfStale(Date.now() + 61_000);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("live account limits", () => {
  beforeEach(() => {
    request.mockReset();
    resetUsageStoreForTests();
  });

  const at = (label: string, checkedAt: string): AccountLimitsReport => ({
    ...accountLimits(label),
    checked_at: checkedAt,
  });

  it("orders reports by when the daemon assembled them", () => {
    const early = at("a", "2026-12-01T10:00:00Z");
    const late = at("b", "2026-12-01T10:05:00Z");
    expect(isNewerAccountLimits(early, null)).toBe(true);
    expect(isNewerAccountLimits(late, early)).toBe(true);
    expect(isNewerAccountLimits(early, late)).toBe(false);
    expect(isNewerAccountLimits(early, early)).toBe(true);
  });

  it("puts a pushed report on screen and drops one older than it", () => {
    startUsageWatch();
    pushed?.(at("background", "2026-12-01T10:05:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("background");
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();

    pushed?.(at("late", "2026-12-01T10:00:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("background");

    pushed?.(at("next", "2026-12-01T10:10:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("next");
  });

  it("keeps a pushed report over a slower answer read before it", async () => {
    startUsageWatch();
    let answer: (value: unknown) => void = () => undefined;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const load = loadAccountLimits();
    pushed?.(at("pushed", "2026-12-01T10:05:00Z"));
    answer({ type: "account_limits", report: at("cached", "2026-12-01T10:00:00Z") });
    await load;
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("pushed");
    expect(getUsageState().accountLimitsLoading).toBe(false);
  });

  it("reads and changes the background interval", async () => {
    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "five_minutes" },
    });
    await loadAccountLimitsSettings();
    expect(request).toHaveBeenLastCalledWith({ type: "get_account_limits_settings" });
    expect(getUsageState().accountLimitsSettings?.refresh_interval).toBe("five_minutes");

    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "one_minute" },
    });
    expect(await setAccountLimitsInterval("one_minute")).toBe(true);
    expect(request).toHaveBeenLastCalledWith({
      type: "set_account_limits_settings",
      settings: { refresh_interval: "one_minute" },
    });
    expect(getUsageState().accountLimitsSettings?.refresh_interval).toBe("one_minute");
  });

  it("keeps whether this connection may change the interval", async () => {
    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "five_minutes" },
      editable: false,
    });
    await loadAccountLimitsSettings();
    expect(getUsageState().accountLimitsSettingsEditable).toBe(false);
    // An older daemon does not say: the picker stays on offer.
    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "five_minutes" },
    });
    await loadAccountLimitsSettings();
    expect(getUsageState().accountLimitsSettingsEditable).toBe(true);
  });

  it("forgets the report's freshness when a proxy profile changes, and reads again while the view is open", async () => {
    startUsageWatch();
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("before") });
    setView("limits");
    await vi.waitFor(() => expect(getUsageState().accountLimits).not.toBeNull());
    expect(request).toHaveBeenCalledTimes(1);

    // Not on screen: only the freshness goes, so the next visit asks.
    proxied?.({ type: "profiles_changed", profiles: [] });
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    loadAccountLimitsIfStale();
    expect(request).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(getUsageState().accountLimitsLoading).toBe(false));

    // On screen: it reads again at once.
    const closed = usagePageOpened();
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("after") });
    proxied?.({ type: "profiles_changed", profiles: [] });
    expect(request).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(getUsageState().accountLimits?.sources[0]?.label).toBe("after"));
    closed();
    // Other proxy news leaves the report alone.
    proxied?.({ type: "models_changed", catalog: { profile_id: "p", models: [] } } as never);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("drops a Limits frame that predates the latest proxy edit, so it cannot restore freshness", async () => {
    startUsageWatch();
    const report = (
      label: string,
      revision: number | undefined,
      checkedAt: string,
    ): AccountLimitsReport => ({
      ...accountLimits(label),
      checked_at: checkedAt,
      ...(revision === undefined ? {} : { config_revision: revision }),
    });
    pushed?.(report("before", 7, "2026-12-01T10:00:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("before");
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();

    // The edit's frame overtakes a background read assembled before it.
    proxied?.({ type: "profiles_changed", profiles: [], config_revision: 8 });
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    pushed?.(report("delayed", 7, "2026-12-01T10:01:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("before");
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    // So opening Limits still reads again.
    request.mockResolvedValue({
      type: "account_limits",
      report: report("after", 8, "2026-12-01T10:02:00Z"),
    });
    loadAccountLimitsIfStale();
    expect(request).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(getUsageState().accountLimits?.sources[0]?.label).toBe("after"));
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();
    // An older daemon names no revision: its reports are taken.
    pushed?.(report("older daemon", undefined, "2026-12-01T10:03:00Z"));
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("older daemon");
  });

  it("goes back to the daemon's interval when the change is refused", async () => {
    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "five_minutes" },
    });
    await loadAccountLimitsSettings();
    request.mockRejectedValueOnce(new Error("this device may not change settings"));
    expect(await setAccountLimitsInterval("off")).toBe(false);
    expect(getUsageState().accountLimitsSettings?.refresh_interval).toBe("five_minutes");
    expect(getUsageState().accountLimitsSettingsError).not.toBeNull();
    expect(getUsageState().accountLimitsSettingsSaving).toBe(false);
  });
});

describe("switching machines", () => {
  beforeEach(() => {
    request.mockReset();
    resetUsageStoreForTests();
    clients.current = { request, name: "a", onReady: clients.onReady };
    startUsageWatch();
  });

  function switchClient(name: string): unknown {
    const next = { request, name, onReady: clients.onReady };
    clients.current = next;
    clients.changed?.(next);
    return next;
  }

  function stamped(label: string, checkedAt: string): AccountLimitsReport {
    return { ...accountLimits(label), checked_at: checkedAt };
  }

  it("forgets the old machine's report, freshness, capability and settings", async () => {
    request.mockResolvedValueOnce({
      type: "account_limits",
      report: stamped("a", "2026-12-01T10:05:00Z"),
    });
    await loadAccountLimits();
    request.mockResolvedValueOnce({
      type: "account_limits_settings",
      settings: { refresh_interval: "one_minute" },
    });
    await loadAccountLimitsSettings();
    expect(getUsageState().accountLimitsSettings).not.toBeNull();

    switchClient("b");
    expect(getUsageState().accountLimits).toBeNull();
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    expect(getUsageState().accountLimitsSettings).toBeNull();

    // Within the minute a fresh view would skip: B is asked anyway, and its
    // report stands even though B's clock is behind A's.
    request.mockResolvedValueOnce({
      type: "account_limits",
      report: stamped("b", "2026-12-01T09:00:00Z"),
    });
    loadAccountLimitsIfStale();
    await vi.waitFor(() => expect(getUsageState().accountLimits?.sources[0]?.label).toBe("b"));
  });

  it("drops answers and frames that the replaced client receives", async () => {
    const old = clients.current;
    let answerOld: (value: unknown) => void = () => undefined;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerOld = resolve;
        }),
    );
    const pending = loadAccountLimits();
    switchClient("b");
    answerOld({ type: "account_limits", report: stamped("a", "2026-12-01T10:05:00Z") });
    await pending;
    expect(getUsageState().accountLimits).toBeNull();

    pushed?.(stamped("a", "2026-12-01T10:06:00Z"), old);
    expect(getUsageState().accountLimits).toBeNull();
    pushed?.(stamped("b", "2026-12-01T09:00:00Z"), clients.current);
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("b");
  });

  it("shows an older daemon as unsupported after a switch, with nothing of the old one", async () => {
    request.mockResolvedValueOnce({
      type: "account_limits",
      report: stamped("a", "2026-12-01T10:05:00Z"),
    });
    await loadAccountLimits();
    switchClient("b");
    request.mockRejectedValueOnce(
      new ReinRequestError(clientProto("unsupported", "accountLimitsUnsupported")),
    );
    loadAccountLimitsIfStale();
    await vi.waitFor(() => expect(getUsageState().accountLimitsUnsupported).toBe(true));
    expect(getUsageState().accountLimits).toBeNull();

    // And back: the capability is asked afresh, not remembered.
    switchClient("a");
    expect(getUsageState().accountLimitsUnsupported).toBe(false);
  });

  it("reads an open Limits view again after a reconnect, even when its report still looked fresh", async () => {
    switchClient("b");
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("before") });
    setView("limits");
    await vi.waitFor(() => expect(getUsageState().accountLimits).not.toBeNull());
    const reads = request.mock.calls.filter(([body]) => body?.type === "get_account_limits").length;

    // Not on screen: the reconnect only forgets the freshness.
    clients.ready?.({ reconnected: true });
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    expect(request.mock.calls.filter(([body]) => body?.type === "get_account_limits").length).toBe(
      reads,
    );

    // On screen: the page's online handler may already have skipped its
    // read, so the reconnect itself reads again.
    const closed = usagePageOpened();
    request.mockResolvedValue({ type: "account_limits", report: accountLimits("after") });
    clients.ready?.({ reconnected: true });
    await vi.waitFor(() => expect(getUsageState().accountLimits?.sources[0]?.label).toBe("after"));
    closed();
  });

  it("takes a restarted daemon's reports after a reconnect, though its revision and clock are behind", () => {
    const client = switchClient("b");
    const report = (label: string, revision: number, checkedAt: string): AccountLimitsReport => ({
      ...stamped(label, checkedAt),
      config_revision: revision,
    });
    // The old daemon's clock ran an hour fast; an edit raised its revision.
    pushed?.(report("old daemon", 1_000, "2026-12-01T10:00:00Z"), client);
    proxied?.({ type: "profiles_changed", profiles: [], config_revision: 1_001 });
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    pushed?.(report("old daemon, refreshed", 1_001, "2026-12-01T10:01:00Z"), client);
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();

    // A first ready is not a reconnect: nothing changes.
    clients.ready?.({ reconnected: false });
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();

    // The clock is corrected and the daemon restarts: the transport
    // reconnects, and the new daemon's revision and times are both lower.
    clients.ready?.({ reconnected: true });
    expect(getUsageState().accountLimitsLoadedAt).toBeNull();
    pushed?.(report("restarted", 900, "2026-12-01T09:05:00Z"), client);
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("restarted");
    expect(getUsageState().accountLimitsLoadedAt).not.toBeNull();
    // From then on the usual order holds again.
    pushed?.(report("delayed", 900, "2026-12-01T09:04:00Z"), client);
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("restarted");
    proxied?.({ type: "profiles_changed", profiles: [], config_revision: 901 });
    pushed?.(report("pre-edit", 900, "2026-12-01T09:06:00Z"), client);
    expect(getUsageState().accountLimits?.sources[0]?.label).toBe("restarted");
  });
});
