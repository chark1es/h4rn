/**
 * Dragging thread rows in the desktop sidebar, as T3 Code does it: between
 * sections to pin, unpin, settle, un-settle or wake, and within Pinned and
 * Active to reorder. Also the range action: press a row's Settle, Un-settle
 * or Wake button and drag across rows to apply it to all of them.
 *
 * Pointer events, not HTML5 drag and drop: the dragged row has to stay the
 * real row (so it can show the drop's verb and hide its status while it
 * moves), the rows around it slide to open the gap, Escape cancels, and the
 * list auto-scrolls. A native drag shows a frozen snapshot instead of the
 * row, cannot update a badge mid-drag, and a Tauri window's file-drop
 * handling intercepts it on Windows. Dragging by pointer needs no new
 * dependency, and the same geometry drives the phone's arrange sheet.
 *
 * Positions are measured once when a drag starts, in the scroll container's
 * content coordinates, so scrolling during the drag only moves the pointer.
 * Rows slide by inline transforms, so a pointer move never re-renders React;
 * only a change of target section or verb does.
 */
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { ThreadSection, ThreadSummary } from "@/gen";
import type { InboxPartition } from "@/lib/inbox";
import { dropInFlight, dropThread } from "@/lib/store/appStore";
import {
  type DropVerb,
  dragGapOffset,
  type ListItem,
  listItemId,
  planDrop,
  resolveDropTarget,
  resolveDropVerb,
  resolveSweepKeys,
  slotAt,
} from "@/lib/threadDrop";

/** How far the pointer moves before a press becomes a drag (T3's activation distance). */
const DRAG_DISTANCE = 4;
/**
 * When there are no pins, a dragged row whose centre comes within this much
 * of the list's top pins (T3's "drag to the top edge"); just below it, the
 * row goes to the top of Active.
 */
const PIN_EDGE = 12;
/** Auto-scroll starts this close to the list's top or bottom. */
const SCROLL_EDGE = 40;

export type DragView = {
  key: string;
  from: ThreadSection;
  /** The section a drop would land in, or `null` where nothing can drop. */
  target: ThreadSection | null;
  /** The verb a drop into another section shows on the row. */
  verb: DropVerb | null;
  /**
   * Where the Pinned/Active boundary sits, in the list's own coordinates,
   * and whether Pinned holds any rows (with none, the top edge pins).
   */
  labels: { active: number; pins: boolean };
};

export type SweepAction = "settle" | "unsettle" | "wake";
export type SweepView = { action: SweepAction; keys: ReadonlySet<string> };

type Measured = {
  id: string;
  /** Content-y of the element's top (or the marker's line). */
  top: number;
  height: number;
  /** The point a dragged row's centre is compared with. */
  center: number;
};

type Session = {
  key: string;
  from: ThreadSection;
  pointerId: number;
  startX: number;
  startY: number;
  /** Content-y at press. */
  startContentY: number;
  started: boolean;
  row: HTMLElement;
  scroller: HTMLElement;
  rootTop: number;
  measured: Measured[];
  slides: Array<{ element: HTMLElement; top: number }>;
  source: Measured | null;
  clientY: number;
  frame: number | null;
  plan: ReturnType<typeof planDrop> | null;
  dropSection: "pinned" | "active" | "settled" | null;
  view: DragView | null;
};

function contentY(scroller: HTMLElement, clientY: number): number {
  return clientY - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

function elementTop(scroller: HTMLElement, element: Element): number {
  return contentY(scroller, element.getBoundingClientRect().top);
}

function scrollerOf(root: HTMLElement): HTMLElement {
  return (root.closest(".q-scroll") as HTMLElement | null) ?? root.parentElement ?? root;
}

/** Swallows the click a drag's release would otherwise send to the row. */
function swallowNextClick(): void {
  const stop = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

export function useThreadDrag(input: {
  enabled: boolean;
  rootRef: RefObject<HTMLElement | null>;
  parts: InboxPartition;
  items: readonly ListItem[];
  /** Active is ordered by return time (the Working section is on). */
  activeTimeOrdered: boolean;
  threads: Record<string, ThreadSummary>;
  /** Runs the range action on each swept thread. */
  onSweep: (action: SweepAction, keys: string[]) => void;
}) {
  const [view, setView] = useState<DragView | null>(null);
  const [sweep, setSweep] = useState<SweepView | null>(null);
  const latest = useRef(input);
  latest.current = input;
  const session = useRef<Session | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  const clearSlides = (current: Session) => {
    for (const { element } of current.slides) element.style.transform = "";
    current.row.style.transform = "";
  };

  // After the render that shows the drop, take the transforms off, so rows
  // land in their new places without sliding a second time.
  useLayoutEffect(() => {
    if (view === null && session.current === null) {
      const root = latest.current.rootRef.current;
      for (const element of root?.querySelectorAll<HTMLElement>("[data-drag-slide]") ?? []) {
        element.style.transform = "";
      }
    }
  }, [view]);

  useEffect(() => () => cleanup.current?.(), []);

  function measure(current: Session, root: HTMLElement): void {
    const { scroller } = current;
    const rootTop = elementTop(scroller, root);
    const byId = new Map<string, HTMLElement>();
    for (const element of root.querySelectorAll<HTMLElement>("[data-drag-item]")) {
      byId.set(element.dataset.dragItem ?? "", element);
    }
    for (const element of root.querySelectorAll<HTMLElement>("[data-drag-marker]")) {
      byId.set(`marker:${element.dataset.dragMarker}`, element);
    }
    const { items, parts } = latest.current;
    const lastPinned = parts.pinned.at(-1);
    const lastPinnedElement = lastPinned ? byId.get(lastPinned.thread_id) : undefined;
    const pinnedBottom = lastPinnedElement
      ? elementTop(scroller, lastPinnedElement) + lastPinnedElement.offsetHeight
      : null;
    current.rootTop = rootTop;
    current.measured = items.map((item) => {
      const id = listItemId(item);
      if (item.kind === "marker" && item.marker === "pinned-header") {
        return { id, top: rootTop - 1, height: 0, center: rootTop - 1 };
      }
      if (item.kind === "marker" && item.marker === "pinned-divider") {
        const line = pinnedBottom ?? rootTop + PIN_EDGE;
        return { id, top: line, height: 0, center: line };
      }
      const element = byId.get(id);
      if (!element)
        return { id, top: Number.POSITIVE_INFINITY, height: 0, center: Number.POSITIVE_INFINITY };
      const top = elementTop(scroller, element);
      const height = element.offsetHeight;
      return { id, top, height, center: item.kind === "thread" ? top + height / 2 : top };
    });
    current.slides = [...root.querySelectorAll<HTMLElement>("[data-drag-slide]")].map(
      (element) => ({ element, top: elementTop(scroller, element) }),
    );
    current.source = current.measured.find((entry) => entry.id === current.key) ?? null;
  }

  function update(current: Session): void {
    const { scroller, source } = current;
    if (!source) return;
    const pointer = contentY(scroller, current.clientY);
    const delta = pointer - current.startContentY;
    // The row never leaves the top of the list, so it is never clipped; the
    // drop still follows the pointer, so the top edge stays reachable.
    const shown = Math.max(delta, current.rootTop - source.top);
    current.row.style.transform = `translateY(${shown}px)`;
    const { items, parts, activeTimeOrdered, threads } = latest.current;
    const draggedIndex = current.measured.findIndex((entry) => entry.id === current.key);
    const slot = slotAt(
      current.measured.map((entry) => entry.center),
      draggedIndex,
      source.center + delta,
    );
    const target = resolveDropTarget(items, current.key, slot);
    const thread = threads[current.key];
    const plan =
      target && thread
        ? planDrop({
            activeKey: current.key,
            activeSection: current.from,
            activePinned: thread.pinned,
            activeSettled: thread.settled_override === "settled",
            target,
            pinnedOrder: parts.pinned.map((row) => row.thread_id),
            pinnedKeysById: new Map(parts.pinned.map((row) => [row.thread_id, row.pin_order_key])),
            activeOrder: parts.active.map((row) => row.thread_id),
            activeKeysById: new Map(
              parts.active.map((row) => [row.thread_id, row.active_order_key]),
            ),
            activeTimeOrdered,
          })
        : null;
    const valid = plan !== null && plan.kind !== "none";
    current.plan = valid ? plan : null;
    current.dropSection = valid && target ? target.section : null;

    // Open the gap where the row will land; a settle or a drop into a
    // time-ordered Active keeps no place, so nothing slides for those.
    const keepsPlace =
      valid &&
      target !== null &&
      target.section !== "settled" &&
      !(target.section === "active" && activeTimeOrdered);
    let insertion = source.top;
    if (keepsPlace) {
      // The first real element at or after the slot is where the gap opens;
      // the Pinned markers are lines, not elements, and can sit below it.
      const rest = current.measured.filter((entry) => entry.id !== current.key);
      const after = rest.slice(slot).find((entry) => entry.height > 0);
      const last = rest.filter((entry) => entry.height > 0).at(-1);
      insertion = after ? after.top : last ? last.top + last.height : source.top;
    }
    for (const { element, top } of current.slides) {
      if (element === current.row) continue;
      const offset = dragGapOffset(top, source.top, source.height, insertion);
      element.style.transform = offset === 0 ? "" : `translateY(${offset}px)`;
    }

    const section = target ? target.section : null;
    const verb = valid ? resolveDropVerb(current.from, section) : null;
    const previous = current.view;
    if (!previous || previous.target !== (valid ? section : null) || previous.verb !== verb) {
      const pinnedLine =
        current.measured.find((entry) => entry.id === "marker:pinned-divider")?.top ??
        current.rootTop;
      current.view = {
        key: current.key,
        from: current.from,
        target: valid ? section : null,
        verb,
        labels: { active: pinnedLine - current.rootTop, pins: parts.pinned.length > 0 },
      };
      setView(current.view);
    }
  }

  function autoScroll(current: Session): void {
    const tick = () => {
      if (session.current !== current) return;
      const bounds = current.scroller.getBoundingClientRect();
      const y = current.clientY;
      const speed =
        y < bounds.top + SCROLL_EDGE
          ? -Math.min(1, (bounds.top + SCROLL_EDGE - y) / SCROLL_EDGE)
          : y > bounds.bottom - SCROLL_EDGE
            ? Math.min(1, (y - bounds.bottom + SCROLL_EDGE) / SCROLL_EDGE)
            : 0;
      if (speed !== 0) {
        const before = current.scroller.scrollTop;
        current.scroller.scrollTop = before + speed * 12;
        if (current.scroller.scrollTop !== before) update(current);
      }
      current.frame = requestAnimationFrame(tick);
    };
    current.frame = requestAnimationFrame(tick);
  }

  function end(current: Session, commit: boolean): void {
    cleanup.current?.();
    cleanup.current = null;
    session.current = null;
    if (current.frame !== null) cancelAnimationFrame(current.frame);
    if (!current.started) return;
    swallowNextClick();
    const plan = current.plan;
    const section = current.dropSection;
    if (commit && plan && section) {
      // The store shows the drop in this same render; the layout effect then
      // takes the transforms off before the frame paints.
      void dropThread(current.key, plan, section);
    } else {
      clearSlides(current);
    }
    setView(null);
  }

  function listen(current: Session): void {
    const move = (event: PointerEvent) => {
      if (event.pointerId !== current.pointerId) return;
      current.clientY = event.clientY;
      if (!current.started) {
        if (
          Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_DISTANCE
        ) {
          return;
        }
        const root = latest.current.rootRef.current;
        if (!root || !latest.current.enabled || dropInFlight()) {
          end(current, false);
          return;
        }
        current.started = true;
        measure(current, root);
        autoScroll(current);
      }
      event.preventDefault();
      update(current);
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId === current.pointerId) end(current, true);
    };
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === current.pointerId) end(current, false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !current.started) return;
      event.preventDefault();
      event.stopPropagation();
      end(current, false);
    };
    const blur = () => end(current, false);
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, { capture: true });
    window.addEventListener("blur", blur);
    cleanup.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, { capture: true });
      window.removeEventListener("blur", blur);
    };
  }

  /** The row's `onPointerDown`: a press that moves far enough becomes a drag. */
  function onRowPointerDown(
    event: ReactPointerEvent<HTMLElement>,
    thread: ThreadSummary,
    section: ThreadSection,
  ): void {
    if (!latest.current.enabled || session.current !== null) return;
    if (event.button !== 0 || event.pointerType === "touch") return;
    // Working rows stay put, as in T3; the row's own buttons keep their press.
    if (section === "working") return;
    if ((event.target as Element).closest("button:not([role='option']), [data-drag-ignore]")) {
      return;
    }
    const root = latest.current.rootRef.current;
    if (!root) return;
    const scroller = scrollerOf(root);
    const current: Session = {
      key: thread.thread_id,
      from: section,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startContentY: contentY(scroller, event.clientY),
      started: false,
      row: event.currentTarget,
      scroller,
      rootTop: 0,
      measured: [],
      slides: [],
      source: null,
      clientY: event.clientY,
      frame: null,
      plan: null,
      dropSection: null,
      view: null,
    };
    session.current = current;
    listen(current);
  }

  /**
   * The range action (T3's sweep): pressing Settle, Un-settle or Wake and
   * dragging up or down applies it to every row of that section between the
   * pressed row and the one under the pointer. A press that does not move is
   * the button's ordinary click.
   */
  function onSweepPointerDown(
    event: ReactPointerEvent<HTMLElement>,
    thread: ThreadSummary,
    section: ThreadSection,
    action: SweepAction,
    canApply: (key: string) => boolean,
  ): void {
    if (event.button !== 0 || session.current !== null) return;
    const root = latest.current.rootRef.current;
    if (!root) return;
    const origin = thread.thread_id;
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let started = false;
    let keys: string[] = [];
    const rowsInSection = () => [
      ...root.querySelectorAll<HTMLElement>(`[data-drag-item][data-drag-section="${section}"]`),
    ];
    const keyAt = (y: number): string | null => {
      let key: string | null = null;
      for (const row of rowsInSection()) {
        if (key !== null && row.getBoundingClientRect().top > y) break;
        key = row.dataset.dragItem ?? null;
      }
      return key;
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, { capture: true });
      if (!started) return;
      swallowNextClick();
      setSweep(null);
      if (commit && keys.length > 0) latest.current.onSweep(action, keys);
    };
    const move = (moved: PointerEvent) => {
      if (moved.pointerId !== pointerId) return;
      if (!started) {
        if (Math.hypot(moved.clientX - startX, moved.clientY - startY) < DRAG_DISTANCE) return;
        started = true;
      }
      moved.preventDefault();
      const order = rowsInSection().map((row) => row.dataset.dragItem ?? "");
      const target = keyAt(moved.clientY);
      if (target === null) return;
      keys = resolveSweepKeys(order, origin, target, canApply);
      setSweep({ action, keys: new Set(keys) });
    };
    const up = (released: PointerEvent) => {
      if (released.pointerId === pointerId) finish(true);
    };
    const cancel = (cancelled: PointerEvent) => {
      if (cancelled.pointerId === pointerId) finish(false);
    };
    const key = (pressed: KeyboardEvent) => {
      if (pressed.key !== "Escape" || !started) return;
      pressed.preventDefault();
      pressed.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, { capture: true });
  }

  return { view, sweep, onRowPointerDown, onSweepPointerDown };
}
