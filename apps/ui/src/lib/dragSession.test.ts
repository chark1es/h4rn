// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { startDragSession } from "./dragSession";

function pointer(type: string, pointerId = 1) {
  return new PointerEvent(type, { pointerId, clientX: 1, clientY: 1, cancelable: true });
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

afterEach(() => setVisibility("visible"));

function start(escapes = true) {
  const target = document.createElement("button");
  document.body.append(target);
  const calls = { move: vi.fn(), release: vi.fn(), cancel: vi.fn() };
  const session = startDragSession({
    pointerId: 1,
    target,
    onMove: calls.move,
    onRelease: calls.release,
    onCancel: calls.cancel,
    escapes: () => escapes,
  });
  return { target, calls, session };
}

/** After an exit, nothing reaches the drag any more: its listeners are gone. */
function expectDetached(calls: ReturnType<typeof start>["calls"], target: Element) {
  window.dispatchEvent(pointer("pointermove"));
  window.dispatchEvent(pointer("pointerup"));
  window.dispatchEvent(pointer("pointercancel"));
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  target.dispatchEvent(pointer("lostpointercapture"));
  expect(calls.move).not.toHaveBeenCalled();
  expect(calls.release.mock.calls.length + calls.cancel.mock.calls.length).toBe(1);
}

describe("a drag session", () => {
  it("passes its own pointer's moves and commits on release", () => {
    const { calls, target, session } = start();
    window.dispatchEvent(pointer("pointermove", 2));
    expect(calls.move).not.toHaveBeenCalled();
    window.dispatchEvent(pointer("pointermove"));
    expect(calls.move).toHaveBeenCalledTimes(1);
    calls.move.mockClear();
    window.dispatchEvent(pointer("pointerup"));
    expect(calls.release).toHaveBeenCalledTimes(1);
    expect(calls.cancel).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
    expectDetached(calls, target);
  });

  it.each([
    ["pointercancel", () => window.dispatchEvent(pointer("pointercancel"))],
    ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
    ["the window losing focus", () => window.dispatchEvent(new Event("blur"))],
    [
      "the page being hidden",
      () => {
        setVisibility("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ],
    ["unmounting", (session: { cancel(): void }) => session.cancel()],
  ])("cancels once on %s and lets go of every listener", (_label, exit) => {
    const { calls, target, session } = start();
    exit(session);
    expect(calls.cancel).toHaveBeenCalledTimes(1);
    expect(calls.release).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
    expectDetached(calls, target);
  });

  it("cancels when the pressed element loses the pointer", () => {
    const { calls, target } = start();
    target.dispatchEvent(pointer("lostpointercapture", 2));
    expect(calls.cancel).not.toHaveBeenCalled();
    target.dispatchEvent(pointer("lostpointercapture"));
    expect(calls.cancel).toHaveBeenCalledTimes(1);
    expectDetached(calls, target);
  });

  it("captures the pointer only when asked, and lets go when it ends", () => {
    const { calls, target, session } = start();
    let held = false;
    const set = vi.fn(() => {
      held = true;
    });
    const release = vi.fn(() => {
      held = false;
    });
    Object.assign(target, {
      setPointerCapture: set,
      releasePointerCapture: release,
      hasPointerCapture: () => held,
    });
    expect(set).not.toHaveBeenCalled();
    session.capture();
    session.capture();
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(1);
    window.dispatchEvent(pointer("pointerup"));
    expect(release).toHaveBeenCalledWith(1);
    // Letting go of its own capture is not an interruption.
    expect(calls.release).toHaveBeenCalledTimes(1);
    expect(calls.cancel).not.toHaveBeenCalled();
  });

  it("cancels when the pressed element leaves the page", () => {
    const { calls, target } = start();
    window.dispatchEvent(pointer("pointermove"));
    expect(calls.move).toHaveBeenCalledTimes(1);
    target.remove();
    // The browser reports a removed element's lost capture to the document.
    document.dispatchEvent(pointer("lostpointercapture"));
    expect(calls.cancel).toHaveBeenCalledTimes(1);
    expect(calls.move).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["moves", "pointermove"],
    ["is released", "pointerup"],
  ])("cancels instead of continuing when the pointer %s after the element left", (_l, type) => {
    const { calls, target } = start();
    target.remove();
    window.dispatchEvent(pointer(type));
    expect(calls.cancel).toHaveBeenCalledTimes(1);
    expect(calls.move).not.toHaveBeenCalled();
    expect(calls.release).not.toHaveBeenCalled();
  });

  it("leaves Escape alone before the press has become a drag", () => {
    const { calls, session } = start(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(calls.cancel).not.toHaveBeenCalled();
    // A page that stays visible does not cancel either.
    document.dispatchEvent(new Event("visibilitychange"));
    expect(session.active).toBe(true);
    session.stop();
    expect(calls.cancel).not.toHaveBeenCalled();
  });
});
