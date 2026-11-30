import { useState } from "react";

/** The level that sends no effort: the harness's own default decides. */
export const DEFAULT_EFFORT = "default";

/**
 * The level a picker keeps when the offered levels change (a new model,
 * harness or agent): the chosen one while it is still offered, else the
 * harness's default.
 */
export function keptEffort(current: string, offered: readonly string[]): string {
  return current === DEFAULT_EFFORT || offered.includes(current) ? current : DEFAULT_EFFORT;
}

/**
 * The thinking level a new-thread form will start with.
 *
 * It starts on the harness's default and keeps the person's choice while the
 * offered levels still include it. The level is derived while rendering, so a
 * model that does not offer the old choice never renders with it.
 */
export function useEffortChoice(
  efforts: readonly string[],
): [level: string, choose: (level: string) => void] {
  const [held, setHeld] = useState(DEFAULT_EFFORT);
  const level = keptEffort(held, efforts);
  if (level !== held) setHeld(level);
  return [level, setHeld];
}

/** The `reasoningEffort` a thread starts with for a picked level. */
export function requestedEffort(level: string): string | null {
  return level === DEFAULT_EFFORT ? null : level;
}
