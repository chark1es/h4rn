import { describe, expect, it } from "vitest";

import { pickSnoozePreset, resolveSnoozePreset, resolveSnoozePresets } from "./snooze";

// Local dates: the presets follow the person's own calendar.
const at = (year: number, month: number, day: number, hour: number, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0, 0);

describe("resolveSnoozePresets", () => {
  it("offers T3's defaults soonest first on a weekday afternoon", () => {
    // Wednesday 2026-12-02 14:00.
    const now = at(2026, 12, 2, 14);
    const presets = resolveSnoozePresets(now);
    expect(presets.map((preset) => preset.label.key)).toEqual([
      "inHours",
      "inHours",
      "thisEvening",
      "tomorrow",
      "nextWeek",
    ]);
    expect(presets[0]?.wake.getTime()).toBe(now.getTime() + 3_600_000);
    expect(presets[2]?.wake).toEqual(at(2026, 12, 2, 18));
    expect(presets[3]?.wake).toEqual(at(2026, 12, 3, 9));
    expect(presets[4]?.wake).toEqual(at(2026, 12, 7, 9));
    // "Next week" does not name the day, so its time does.
    expect(presets[4]?.showDay).toBe(true);
    expect(presets[3]?.showDay).toBe(false);
  });

  it("leaves out this evening once it has passed", () => {
    const presets = resolveSnoozePresets(at(2026, 12, 2, 19));
    expect(presets.some((preset) => preset.label.key === "thisEvening")).toBe(false);
  });

  it("calls Monday tomorrow on a Sunday and keeps one row per wake minute", () => {
    // Sunday 2026-12-06 10:00: tomorrow 9:00 and Monday 9:00 are the same minute.
    const presets = resolveSnoozePresets(at(2026, 12, 6, 10));
    const labels = presets.map((preset) => preset.label.key);
    expect(labels.filter((key) => key === "tomorrow")).toHaveLength(1);
    expect(labels).not.toContain("nextWeek");
  });

  it("words durations by the largest whole unit", () => {
    const now = at(2026, 12, 2, 14);
    expect(resolveSnoozePreset({ kind: "after", minutes: 90 }, now)?.label).toEqual({
      key: "inMinutes",
      count: 90,
    });
    expect(resolveSnoozePreset({ kind: "after", minutes: 2 * 24 * 60 }, now)?.label).toEqual({
      key: "inDays",
      count: 2,
    });
  });
});

describe("pickSnoozePreset", () => {
  it("starts a duration when it is picked, not when the menu opened", () => {
    const opened = at(2026, 12, 2, 14);
    const shown = resolveSnoozePresets(opened);
    const picked = pickSnoozePreset(shown, "after:60", at(2026, 12, 2, 14, 5));
    expect(picked?.wake).toEqual(at(2026, 12, 2, 15, 5));
  });

  it("keeps the wake a set time showed", () => {
    const shown = resolveSnoozePresets(at(2026, 12, 2, 14));
    const picked = pickSnoozePreset(shown, "at:tomorrow:09:00", at(2026, 12, 2, 14, 5));
    expect(picked?.wake).toEqual(at(2026, 12, 3, 9));
  });
});
