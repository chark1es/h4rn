/**
 * One pointer drag's listeners and exits, shared by the sidebar's row drag,
 * its range sweep and the phone's Arrange sheet, so every drag ends the same
 * way. A release commits; everything else cancels: Escape, `pointercancel`,
 * losing pointer capture, the window losing focus, the page being hidden,
 * and `cancel()` (the owner unmounting or closing).
 *
 * The session is the single owner of its window listeners: whichever exit
 * comes first removes them all, and the rest do nothing.
 */
export type DragSession = {
  /** Ends the drag without committing, as any interruption does. */
  cancel(): void;
  /** Removes the listeners without calling back (the owner is ending the drag itself). */
  stop(): void;
  readonly active: boolean;
};

export function startDragSession(options: {
  pointerId: number;
  /** The element that took the press; losing pointer capture there cancels. */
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
  const ours = (event: PointerEvent) => event.pointerId === pointerId;

  const move = (event: PointerEvent) => {
    if (ours(event)) options.onMove(event);
  };
  const up = (event: PointerEvent) => {
    if (!ours(event)) return;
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
    target?.removeEventListener("lostpointercapture", interrupted as EventListener);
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
  target?.addEventListener("lostpointercapture", interrupted as EventListener);

  return {
    cancel,
    stop,
    get active() {
      return active;
    },
  };
}
