// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  effortFromItemValue,
  effortItemValue,
  keptEffort,
  UNSET_EFFORT_ITEM,
  useEffortChoice,
} from "./effortChoice";

describe("new-thread thinking level", () => {
  it("keeps a level that is still offered and otherwise returns to none", () => {
    expect(keptEffort("high", ["low", "high"])).toBe("high");
    expect(keptEffort("max", ["low", "high"])).toBeNull();
    expect(keptEffort(null, [])).toBeNull();
    // The daemon matches levels case-insensitively; so does the picker.
    expect(keptEffort("HIGH", ["low", "high"])).toBe("high");
  });

  it("never mistakes a level for the unset item, whatever it is named", () => {
    for (const level of ["default", "unset", "level:x", "high"]) {
      const value = effortItemValue(level);
      expect(value).not.toBe(UNSET_EFFORT_ITEM);
      expect(effortFromItemValue(value)).toBe(level);
    }
    expect(effortItemValue(null)).toBe(UNSET_EFFORT_ITEM);
    expect(effortFromItemValue(UNSET_EFFORT_ITEM)).toBeNull();
  });

  it("follows the offered levels as the model changes", () => {
    const { result, rerender } = renderHook(({ efforts }) => useEffortChoice(efforts), {
      initialProps: { efforts: ["low", "high", "max"] },
    });
    expect(result.current[0]).toBeNull();

    act(() => result.current[1]("high"));
    expect(result.current[0]).toBe("high");

    // Another model that still offers it keeps the choice.
    rerender({ efforts: ["high"] });
    expect(result.current[0]).toBe("high");

    // One that does not returns to none, and stays there.
    rerender({ efforts: ["low"] });
    expect(result.current[0]).toBeNull();
    rerender({ efforts: ["low", "high"] });
    expect(result.current[0]).toBeNull();
  });

  it("can pick a level literally named default", () => {
    const { result } = renderHook(() => useEffortChoice(["default", "high"]));
    act(() => result.current[1]("default"));
    expect(result.current[0]).toBe("default");
  });
});
