// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { PermissionPicker } from "@/components/thread/PermissionPicker";
import { threadModeChoices } from "@/lib/threadControls";
import { installPopupStubs } from "@/test/popups";

import { ModelPicker, type ModelPickerGroup } from "./ModelPicker";

beforeAll(installPopupStubs);
afterEach(cleanup);

const GROUPS: ModelPickerGroup[] = [
  {
    key: "claude_code",
    label: "Claude Code",
    options: [
      { id: "default", label: "Default (Model A)" },
      { id: "model-a", label: "Model A" },
    ],
  },
  { key: "proxy", label: "Through CLIProxyAPI", options: [{ id: "routed-x" }] },
];

function open() {
  fireEvent.click(screen.getByRole("button", { name: /^Model/ }));
  return screen.getByRole("combobox", { name: "Model" });
}

const visibleOptions = () =>
  screen
    .getAllByRole("option")
    .filter((row) => !row.closest("[hidden]"))
    .map((row) => row.textContent ?? "");

describe("ModelPicker", () => {
  it("shows the chosen model's name, and lists each provider's models under its name", () => {
    render(<ModelPicker label="Model" groups={GROUPS} value="model-a" onPick={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^Model/ }).textContent).toContain("Model A");
    open();
    const claude = screen.getByRole("group", { name: "Claude Code" });
    expect(within(claude).getAllByRole("option")).toHaveLength(2);
    expect(
      within(screen.getByRole("group", { name: "Through CLIProxyAPI" })).getByRole("option")
        .textContent,
    ).toContain("routed-x");
  });

  it("finds a model by its id as well as its name", () => {
    render(<ModelPicker label="Model" groups={GROUPS} value="" onPick={vi.fn()} />);
    const search = open();
    fireEvent.change(search, { target: { value: "model-a" } });
    expect(visibleOptions().some((text) => text.includes("Model A"))).toBe(true);
    expect(visibleOptions().some((text) => text.includes("routed-x"))).toBe(false);
  });

  it("reports the group a model came from", async () => {
    const onPick = vi.fn();
    render(<ModelPicker label="Model" groups={GROUPS} value="" onPick={onPick} />);
    open();
    fireEvent.click(screen.getByRole("option", { name: /routed-x/ }));
    expect(onPick).toHaveBeenCalledWith("routed-x", "proxy");
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull());
  });

  it("stays open when the pick is refused", async () => {
    const onPick = vi.fn(async () => false);
    render(<ModelPicker label="Model" groups={GROUPS} value="" onPick={onPick} />);
    open();
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: /^Model A/ }));
    });
    expect(onPick).toHaveBeenCalledWith("model-a", "claude_code");
    expect(screen.getByRole("combobox", { name: "Model" })).toBeTruthy();
  });

  it("offers a typed id only when nothing matches it exactly", () => {
    render(<ModelPicker label="Model" groups={GROUPS} value="" onPick={vi.fn()} />);
    const search = open();
    fireEvent.change(search, { target: { value: "model-a" } });
    expect(screen.queryByRole("option", { name: /Use “model-a”/ })).toBeNull();
    fireEvent.change(search, { target: { value: "model-z" } });
    // Two providers: one row each, so the id goes to the one meant.
    expect(screen.getAllByRole("option", { name: /Use “model-z”/ })).toHaveLength(2);
  });
});

describe("PermissionPicker", () => {
  it("moves along the row with Left and Right and names the mode in focus", () => {
    render(
      <PermissionPicker
        modes={threadModeChoices("claude_code")}
        value="approval_required"
        onChange={vi.fn()}
        open
      />,
    );
    const row = screen.getByRole("group", { name: "Permission mode" });
    const [first, second] = within(row).getAllByRole("menuitemradio");
    if (!first || !second) throw new Error("no modes");
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(second);
    // The focused mode is named under the row (each segment also carries it as its description).
    const shown = screen
      .getAllByText("Edits files on its own; asks before commands.")
      .filter((node) => !node.closest(".sr-only"));
    expect(shown).toHaveLength(1);
    fireEvent.keyDown(second, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(first);
  });
});
