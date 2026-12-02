// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { installPopupStubs } from "@/test/popups";

import { EffortPicker } from "./EffortPicker";

beforeAll(installPopupStubs);
afterEach(cleanup);

describe("EffortPicker", () => {
  it("names and shows a trigger that only holds Fast, even with Fast off", () => {
    const { container } = render(
      <EffortPicker
        efforts={[]}
        value={null}
        onChange={vi.fn()}
        fast={{ offered: true, value: false, onChange: vi.fn() }}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Fast: Off" });
    expect(trigger.getAttribute("title")).toBe("Fast: Off");
    // Something to see, not an empty button.
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(container.querySelectorAll("[data-effort-trigger]").length).toBe(1);
  });

  it("names the level and Fast together when both are there", () => {
    render(
      <EffortPicker
        efforts={["low", "high"]}
        value={null}
        onChange={vi.fn()}
        fast={{ offered: true, value: true, onChange: vi.fn() }}
      />,
    );
    expect(screen.getByRole("button", { name: "Reasoning effort: Default · Fast" })).toBeTruthy();
  });

  it("renders nothing with no level and no fast tier", () => {
    const { container } = render(<EffortPicker efforts={[]} value={null} onChange={vi.fn()} />);
    expect(container.querySelector("[data-effort-trigger]")).toBeNull();
  });
});
