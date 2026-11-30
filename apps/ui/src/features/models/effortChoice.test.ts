// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DEFAULT_EFFORT, keptEffort, requestedEffort, useEffortChoice } from "./effortChoice";

describe("new-thread thinking level", () => {
  it("keeps a level that is still offered and otherwise returns to the default", () => {
    expect(keptEffort("high", ["low", "high"])).toBe("high");
    expect(keptEffort("max", ["low", "high"])).toBe(DEFAULT_EFFORT);
    expect(keptEffort(DEFAULT_EFFORT, [])).toBe(DEFAULT_EFFORT);
  });

  it("sends no effort for the default level", () => {
    expect(requestedEffort(DEFAULT_EFFORT)).toBeNull();
    expect(requestedEffort("high")).toBe("high");
  });

  it("follows the offered levels as the model changes", () => {
    const { result, rerender } = renderHook(({ efforts }) => useEffortChoice(efforts), {
      initialProps: { efforts: ["low", "high", "max"] },
    });
    expect(result.current[0]).toBe(DEFAULT_EFFORT);

    act(() => result.current[1]("high"));
    expect(result.current[0]).toBe("high");

    // Another model that still offers it keeps the choice.
    rerender({ efforts: ["high"] });
    expect(result.current[0]).toBe("high");

    // One that does not returns to the default, and stays there.
    rerender({ efforts: ["low"] });
    expect(result.current[0]).toBe(DEFAULT_EFFORT);
    rerender({ efforts: ["low", "high"] });
    expect(result.current[0]).toBe(DEFAULT_EFFORT);
  });
});
