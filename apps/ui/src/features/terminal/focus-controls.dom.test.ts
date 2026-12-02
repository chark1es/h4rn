// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { focusTerminalControls, registerTerminalControls } from "./focus-controls";

const cleanups: Array<() => void> = [];

function panel(focus: () => boolean) {
  const root = document.createElement("section");
  const input = document.createElement("textarea");
  root.append(input);
  document.body.append(root);
  cleanups.push(registerTerminalControls({ root, focus }));
  cleanups.push(() => root.remove());
  return { root, input };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("focusTerminalControls", () => {
  it("does nothing without a shown panel", () => {
    expect(focusTerminalControls()).toBe(false);
  });

  it("uses the panel that holds focus", () => {
    const calls: string[] = [];
    panel(() => {
      calls.push("first");
      return true;
    });
    const second = panel(() => {
      calls.push("second");
      return true;
    });
    second.input.focus();
    expect(focusTerminalControls()).toBe(true);
    expect(calls).toEqual(["second"]);
  });

  it("reports nothing done when the panel has no target", () => {
    panel(() => false);
    expect(focusTerminalControls()).toBe(false);
  });

  it("leaves focus alone while an alert dialog is open", () => {
    const calls: string[] = [];
    panel(() => {
      calls.push("focus");
      return true;
    });
    // ConfirmDialog renders an alertdialog.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    cleanups.push(() => dialog.remove());
    expect(focusTerminalControls()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("leaves focus alone while a modal dialog is open", () => {
    const calls: string[] = [];
    panel(() => {
      calls.push("focus");
      return true;
    });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    cleanups.push(() => dialog.remove());
    expect(focusTerminalControls()).toBe(false);
    expect(calls).toEqual([]);
  });
});
