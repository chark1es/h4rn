/**
 * One pointer drag's listeners and exits, shared by the sidebar's row drag,
 * its range sweep and the phone's Arrange sheet, so every drag ends the same
 * way. A release commits; everything else cancels: Escape, `pointercancel`,
 * the window losing focus, the page being hidden, `cancel()` (the owner
 * unmounting or closing), and the pressed element leaving the page.
 *
 * Once the press becomes a drag, the owner calls `capture()`: the pressed
 * element takes pointer capture, so the drag keeps its pointer over other
 * windows' frames and iframes, and losing that capture cancels. A press that
 * has not moved is not captured, so its click still lands where it was made.
 * The drag's own hit-testing is by geometry, so capture does not change
 * where a drop lands.
 *
 * The session is the single owner of its listeners and its capture:
 * whichever exit comes first removes them all, and the rest do nothing.
 */
export type DragSession = {
  /** Ends the drag without committing, as any interruption does. */
  cancel(): void;
  /** Removes the listeners without calling back (the owner is ending the drag itself). */
  stop(): void;
  /** Holds the pointer on the pressed element for the rest of the drag. */
  capture(): void;
  readonly active: boolean;
};

export function startDragSession(options: {
  pointerId: number;
  /**
   * The element that took the press. It holds the pointer once `capture()`
   * is called; losing that capture, or the element leaving the page, cancels.
   */
  target?: Element | null;
  onMove: (event: PointerEvent) => void;
  onRelease: (event: PointerEvent) => void;
  /** Called once, for any exit but a release. */
  onCancel: () => void;
  /**
   * Whether Escape ends the drag now. A press that has not moved yet leaves
   * Escape to whatever else listens for it.
   */
  escapes?: () => boolean;
}): DragSession {
  const { pointerId, target } = options;
  let active = true;
  let captured = false;
  const ours = (event: PointerEvent) => event.pointerId === pointerId;
  // A row removed mid-drag (another device moved or deleted its thread)
  // takes its capture with it, and the browser may report that only to the
  // document, so each event checks the element is still there.
  const detached = () => target != null && !target.isConnected;

  const move = (event: PointerEvent) => {
    if (!ours(event)) return;
    if (detached()) cancel();
    else options.onMove(event);
  };
  const up = (event: PointerEvent) => {
    if (!ours(event)) return;
    if (detached()) {
      cancel();
      return;
    }
    stop();
    options.onRelease(event);
  };
  const interrupted = (event: PointerEvent) => {
    if (ours(event)) cancel();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !(options.escapes?.() ?? true)) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };
  const hidden = () => {
    if (document.visibilityState === "hidden") cancel();
  };
  const blur = () => cancel();

  function stop(): void {
    if (!active) return;
    active = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", interrupted);
    window.removeEventListener("keydown", key, { capture: true });
    window.removeEventListener("blur", blur);
    document.removeEventListener("visibilitychange", hidden);
    document.removeEventListener("lostpointercapture", interrupted as EventListener, {
      capture: true,
    });
    // The listener is gone first, so letting go here does not cancel.
    if (captured && target?.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  }

  function capture(): void {
    if (!active || captured || !target?.setPointerCapture) return;
    try {
      target.setPointerCapture(pointerId);
      captured = true;
    } catch {
      // The pointer is already up or gone; its release or cancel ends the drag.
    }
  }

  function cancel(): void {
    if (!active) return;
    stop();
    options.onCancel();
  }

  window.addEventListener("pointermove", move, { passive: false });
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", interrupted);
  window.addEventListener("keydown", key, { capture: true });
  window.addEventListener("blur", blur);
  document.addEventListener("visibilitychange", hidden);
  // Heard on the document: an element removed from the page loses its
  // capture there, not on itself.
  document.addEventListener("lostpointercapture", interrupted as EventListener, {
    capture: true,
  });

  return {
    cancel,
    stop,
    capture,
    get active() {
      return active;
    },
  };
}
