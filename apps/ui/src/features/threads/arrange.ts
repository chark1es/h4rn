/** Whether the phone's Arrange threads sheet is open (T3's `threadArrangementOpenAtom`). */
import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

export function openArrange(): void {
  set(true);
}

export function closeArrange(): void {
  set(false);
}

export function useArrangeOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
    () => open,
  );
}
