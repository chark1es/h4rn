import { describe, expect, it } from "vitest";

import { curvePath, nearestIndex, niceScale } from "./UsageLineChart";

describe("usage line chart", () => {
  it("snaps the crosshair to the nearest bucket and clamps at the edges", () => {
    expect(nearestIndex(0, 3)).toBe(0);
    expect(nearestIndex(0.24, 3)).toBe(0);
    expect(nearestIndex(0.26, 3)).toBe(1);
    expect(nearestIndex(1.5, 3)).toBe(2);
    expect(nearestIndex(0.7, 1)).toBe(0);
  });

  it("ends the axis on a round step with about four gridlines", () => {
    expect(niceScale(0)).toEqual({ max: 0, ticks: [0] });
    expect(niceScale(31_000)).toEqual({ max: 40_000, ticks: [0, 10_000, 20_000, 30_000, 40_000] });
    expect(niceScale(9)).toEqual({ max: 10, ticks: [0, 5, 10] });
  });

  it("draws a smooth curve through every point, and a single point flat across", () => {
    const path = curvePath([
      { x: 0, y: 100 },
      { x: 480, y: 20 },
      { x: 960, y: 60 },
    ]);
    expect(path.startsWith("M0.00,100.00")).toBe(true);
    expect(path.match(/C/g)).toHaveLength(2);
    expect(path.endsWith("960.00,60.00")).toBe(true);
    expect(curvePath([{ x: 0, y: 40 }])).toBe("M0,40.00 L960,40.00");
    expect(curvePath([])).toBe("");
  });
});
