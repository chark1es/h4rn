import { describe, expect, it } from "vitest";

import { nearestIndex, niceCeil, pointX } from "./UsageLineChart";

describe("usage line chart geometry", () => {
  it("spreads buckets across the plot and centres a single one", () => {
    // 48 px of axis on the left, 6 px of room on the right.
    expect(pointX(0, 3, 454)).toBe(48);
    expect(pointX(1, 3, 454)).toBe(248);
    expect(pointX(2, 3, 454)).toBe(448);
    expect(pointX(0, 1, 454)).toBe(248);
  });

  it("snaps the crosshair to the nearest bucket and clamps at the edges", () => {
    expect(nearestIndex(0, 3, 454)).toBe(0);
    expect(nearestIndex(140, 3, 454)).toBe(0);
    expect(nearestIndex(160, 3, 454)).toBe(1);
    expect(nearestIndex(9_999, 3, 454)).toBe(2);
    expect(nearestIndex(300, 1, 454)).toBe(0);
  });

  it("rounds the axis top up to a readable step", () => {
    expect(niceCeil(1)).toBe(1);
    expect(niceCeil(31_000)).toBe(50_000);
    expect(niceCeil(22_000)).toBe(25_000);
    expect(niceCeil(0.42)).toBe(0.5);
  });
});
