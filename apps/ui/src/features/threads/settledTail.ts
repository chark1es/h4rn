/**
 * How many Settled rows the shelf shows before "Show more".
 *
 * It lives outside the list component so Next and Previous thread walk the
 * same tail the list renders. Like T3's, it is not saved: a reload starts
 * again at the first page.
 */

import { useSyncExternalStore } from "react";

import { SETTLED_TAIL_INITIAL, SETTLED_TAIL_PAGE } from "@/lib/inbox";

let count = SETTLED_TAIL_INITIAL;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(next: number): void {
  if (next === count) return;
  count = next;
  for (const listener of listeners) listener();
}

export function getSettledTailCount(): number {
  return count;
}

/** "Show more": one more page of Settled rows. */
export function showMoreSettled(): void {
  set(count + SETTLED_TAIL_PAGE);
}

/** Back to the first page; tests use it. */
export function resetSettledTail(): void {
  set(SETTLED_TAIL_INITIAL);
}

export function useSettledTailCount(): number {
  return useSyncExternalStore(subscribe, getSettledTailCount, getSettledTailCount);
}
