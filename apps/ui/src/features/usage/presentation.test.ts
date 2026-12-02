import { afterEach, describe, expect, it } from "vitest";

import type { LimitWindow, UsageBucketPoint, UsageReport, UsageTotals } from "@/gen";
import { setLocalePreference } from "@/lib/i18n";
import {
  bucketLabel,
  bucketTotal,
  countdownPrecise,
  firstToken,
  limitTone,
  percent,
  resetCountdown,
  seriesColor,
  windowAmountLeft,
  windowName,
  windowRemainingPercent,
  windowUsedPercent,
} from "./presentation";
import { bucketFor, rangeFor, seriesTotals, totalsValue } from "./usageStore";

const DAY = 24 * 60 * 60 * 1000;

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    input_tokens: 120,
    output_tokens: 30,
    cached_input_tokens: 40,
    cached_creation_tokens: 0,
    cost_micros: 1_500_000,
    ttft_ms: 640,
    tps: 42,
    wall_ms: 8_000,
    generation_ms: 5_000,
    active_ms: 6_000,
    idle_ms: 2_000,
    runtime_ms: 10_000,
    turns: 1,
    ...overrides,
  };
}

function point(start: string, overrides: Partial<UsageTotals> = {}): UsageBucketPoint {
  return {
    start,
    end: new Date(Date.parse(start) + DAY).toISOString(),
    totals: totals(overrides),
  };
}

describe("usage range and bucket selection", () => {
  const now = Date.parse("2026-11-13T15:30:00.000Z");

  it("maps today to local midnight and leaves the end open", () => {
    const range = rangeFor("today", now);
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    expect(range).toEqual({ since: start.toISOString(), until: null });
  });

  it("maps 14 and 30 days to rolling windows", () => {
    expect(rangeFor("14d", now)).toEqual({
      since: new Date(now - 14 * DAY).toISOString(),
      until: null,
    });
    expect(rangeFor("30d", now)).toEqual({
      since: new Date(now - 30 * DAY).toISOString(),
      until: null,
    });
  });

  it("keeps all unbounded", () => {
    expect(rangeFor("all", now)).toEqual({ since: null, until: null });
  });

  it("buckets today hourly and longer ranges daily", () => {
    expect(bucketFor("today")).toBe("hour");
    expect(bucketFor("14d")).toBe("day");
    expect(bucketFor("30d")).toBe("day");
    expect(bucketFor("all")).toBe("day");
  });
});

describe("usage series helpers", () => {
  const report: UsageReport = {
    scope: "global",
    scope_id: null,
    range: { since: null, until: null },
    group_by: "model",
    bucket: "day",
    series_group_by: "harness",
    totals: totals(),
    buckets: [
      point("2026-11-12T00:00:00.000Z"),
      point("2026-11-13T00:00:00.000Z", { input_tokens: 0, output_tokens: 0 }),
    ],
    series: [
      {
        key: "claude_code",
        points: [
          point("2026-11-12T00:00:00.000Z"),
          point("2026-11-13T00:00:00.000Z", { input_tokens: 0, output_tokens: 0 }),
        ],
      },
      {
        key: "codex",
        points: [
          point("2026-11-12T00:00:00.000Z", { input_tokens: 10, output_tokens: 5 }),
          point("2026-11-13T00:00:00.000Z", { input_tokens: 20, output_tokens: 7 }),
        ],
      },
    ],
    groups: [],
  };

  it("totals every point in a stacked series", () => {
    expect(seriesTotals(report)).toEqual([
      { key: "claude_code", total: 150 },
      { key: "codex", total: 42 },
    ]);
  });

  it("returns no series for a missing report", () => {
    expect(seriesTotals(null)).toEqual([]);
  });

  it("picks the metric value from totals", () => {
    expect(totalsValue(totals(), "tokens")).toBe(150);
    expect(totalsValue(totals(), "cost")).toBeCloseTo(1.5);
  });

  it("uses the same token and cost bases for a chart bar", () => {
    const bucket = point("2026-11-12T00:00:00.000Z");
    expect(bucketTotal(bucket, "tokens")).toBe(150);
    expect(bucketTotal(bucket, "cost")).toBeCloseTo(1.5);
  });
});

describe("usage presentation formatting", () => {
  const now = Date.parse("2026-11-13T15:30:00.000Z");

  it("counts down to the daemon's reset instant", () => {
    expect(countdownPrecise(new Date(now + 3_600_000).toISOString(), now)).toBe("1h 00m");
    expect(countdownPrecise(new Date(now + 125_000).toISOString(), now)).toBe("2m 05s");
    expect(countdownPrecise(new Date(now + 9_000).toISOString(), now)).toBe("9s");
    expect(countdownPrecise(new Date(now - 1).toISOString(), now)).toBe("now");
    expect(countdownPrecise(null, now)).toBe("unknown");
    expect(countdownPrecise("not-a-date", now)).toBe("unknown");
  });

  it("formats first token in the unit the number deserves", () => {
    expect(firstToken(0)).toBe("—");
    expect(firstToken(420)).toBe("420ms");
    expect(firstToken(1_700)).toBe("1.7s");
    expect(firstToken(999.6)).toBe("1.0s");
  });

  it("clamps percentages into a renderable range", () => {
    expect(percent(6_000, 8_000)).toBe(75);
    expect(percent(0, 0)).toBe(0);
    expect(percent(-1, 10)).toBe(0);
    expect(percent(11, 10)).toBe(100);
  });

  it("labels day buckets without a time component", () => {
    const localNoon = new Date(2026, 10, 12, 12).toISOString();
    const label = bucketLabel(point(localNoon), "day");
    expect(label).toContain("12");
    expect(bucketLabel({ start: "bad", end: "bad", totals: totals() }, "day")).toBe("—");
  });

  it("keeps a harness colour across scopes", () => {
    expect(seriesColor("claude_code", 0)).toBe("var(--s1)");
    expect(seriesColor("codex", 1)).toBe("var(--s2)");
    expect(seriesColor("opencode", 2)).toBe("var(--s3)");
    expect(seriesColor("antigravity", 3)).toBe("var(--s4)");
    expect(seriesColor("unknown", 4)).toBe("var(--s1)");
  });
});

function limitWindow(overrides: Partial<LimitWindow> = {}): LimitWindow {
  return {
    id: "five_hour",
    kind: "session",
    label: null,
    used_percent: null,
    used: null,
    limit: null,
    unit: null,
    window_minutes: 300,
    resets_at: null,
    observed: false,
    observed_at: null,
    ...overrides,
  };
}

describe("account limit windows", () => {
  afterEach(async () => {
    await setLocalePreference("en");
  });

  it("shows what is left, never rounding a sliver to empty or full", () => {
    expect(windowRemainingPercent(limitWindow({ used_percent: 38 }))).toBe(62);
    expect(windowRemainingPercent(limitWindow({ used_percent: 100 }))).toBe(0);
    expect(windowRemainingPercent(limitWindow({ used_percent: 120 }))).toBe(0);
    expect(windowRemainingPercent(limitWindow({ used_percent: 99.8 }))).toBe(1);
    expect(windowRemainingPercent(limitWindow({ used_percent: 0.2 }))).toBe(99);
    expect(windowRemainingPercent(limitWindow({ used_percent: 0 }))).toBe(100);
    expect(windowRemainingPercent(limitWindow())).toBeNull();
  });

  it("derives a credit metric's share from what is used of the allowance", () => {
    const credits = limitWindow({ id: "credits:weekly", kind: "credits", used: 7.6, limit: 20 });
    expect(windowUsedPercent(credits)).toBeCloseTo(38);
    expect(windowRemainingPercent(credits)).toBe(62);
    expect(windowUsedPercent(limitWindow({ used: 3, limit: 0 }))).toBeNull();
    // The provider's own percentage wins over the amounts.
    expect(windowUsedPercent(limitWindow({ used_percent: 10, used: 7.6, limit: 20 }))).toBe(10);
  });

  it("turns amber at a quarter left and red at nothing left", () => {
    expect(limitTone(null)).toBe("");
    expect(limitTone(26)).toBe("");
    expect(limitTone(25)).toBe("warn");
    expect(limitTone(1)).toBe("warn");
    expect(limitTone(0)).toBe("danger");
  });

  it("names known windows and keeps the provider's own names", () => {
    expect(windowName(limitWindow())).toBe("5-hour");
    expect(windowName(limitWindow({ id: "seven_day", kind: "weekly" }))).toBe("Weekly");
    expect(windowName(limitWindow({ id: "seven_day:opus", kind: "weekly", label: "Opus" }))).toBe(
      "Weekly · Opus",
    );
    expect(windowName(limitWindow({ id: "seven_day:opus", kind: "weekly" }))).toBe("Weekly · opus");
    expect(windowName(limitWindow({ id: "extra_usage", kind: "monthly" }))).toBe("Extra usage");
    expect(windowName(limitWindow({ id: "primary", window_minutes: 480 }))).toBe("8-hour");
    expect(windowName(limitWindow({ id: "secondary", window_minutes: 10_080 }))).toBe("Weekly");
    expect(windowName(limitWindow({ id: "secondary", window_minutes: 1440 }))).toBe("Daily");
    expect(windowName(limitWindow({ id: "secondary", window_minutes: 4320 }))).toBe("3-day");
    expect(windowName(limitWindow({ id: "secondary", window_minutes: 43_200 }))).toBe("Monthly");
    expect(windowName(limitWindow({ id: "primary", window_minutes: 90 }))).toBe("90-minute");
    expect(
      windowName(limitWindow({ id: "spark:primary", label: "GPT-5.5 Spark", window_minutes: 300 })),
    ).toBe("5-hour · GPT-5.5 Spark");
    expect(windowName(limitWindow({ id: "pro:requests", label: "Pro requests" }))).toBe(
      "Pro requests",
    );
    expect(windowName(limitWindow({ id: "credits:x", kind: "credits", label: null }))).toBe(
      "Credits",
    );
    expect(
      windowName(limitWindow({ id: "credits:weekly", kind: "credits", label: "Weekly credits" })),
    ).toBe("Weekly credits");
    expect(windowName(limitWindow({ id: "odd", kind: "daily", window_minutes: null }))).toBe(
      "Daily",
    );
  });

  it("writes what is left of a credit metric as money or in its unit", () => {
    expect(
      windowAmountLeft(limitWindow({ kind: "credits", used: 7.6, limit: 20, unit: "USD" })),
    ).toBe("$12.40 of $20 left");
    expect(
      windowAmountLeft(limitWindow({ kind: "credits", used: 200, limit: 500, unit: "requests" })),
    ).toBe("300 of 500 requests left");
    expect(windowAmountLeft(limitWindow({ kind: "credits", used: 25, limit: 20 }))).toBe(
      "0 of 20 left",
    );
    expect(windowAmountLeft(limitWindow({ used_percent: 40 }))).toBeNull();
  });

  it("counts down coarsely to a reset, in each language's units", async () => {
    const now = Date.parse("2026-11-13T15:30:00.000Z");
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(resetCountdown(at(14 * 60_000 - 5_000), now)).toBe("14m");
    expect(resetCountdown(at(2 * 3_600_000 + 14 * 60_000), now)).toBe("2h 14m");
    expect(resetCountdown(at(4 * 86_400_000 + 6 * 3_600_000), now)).toBe("4d 6h");
    expect(resetCountdown(at(2 * 86_400_000), now)).toBe("2d");
    expect(resetCountdown(at(-1), now)).toBeNull();
    expect(resetCountdown(null, now)).toBeNull();

    await setLocalePreference("ja");
    expect(resetCountdown(at(4 * 86_400_000 + 6 * 3_600_000), now)).toBe("4日6時間");
    await setLocalePreference("zh-CN");
    expect(resetCountdown(at(4 * 86_400_000 + 6 * 3_600_000), now)).toBe("4天6小时");
  });
});
