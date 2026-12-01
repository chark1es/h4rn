import { useState } from "react";

/**
 * The picked thinking level: a level the harness names, or `null` for none
 * (the harness's own default decides). `null` rather than a word, because an
 * agent may name a level anything, `default` included.
 */
export type EffortLevel = string | null;

/** The picker item that sends no level. */
export const UNSET_EFFORT_ITEM = "unset";
const LEVEL_ITEM = "level:";

/**
 * A picker item value for `level`. Levels are prefixed and the unset item is
 * not, so no level (not even one named `unset` or `default`) can stand for it.
 */
export function effortItemValue(level: EffortLevel): string {
  return level === null ? UNSET_EFFORT_ITEM : `${LEVEL_ITEM}${level}`;
}

/** The level a picker item value stands for. */
export function effortFromItemValue(value: string): EffortLevel {
  return value.startsWith(LEVEL_ITEM) ? value.slice(LEVEL_ITEM.length) : null;
}

/**
 * The level a picker keeps when the offered levels change (a new model,
 * harness or agent): the chosen one while it is still offered, else none.
 * Levels match case-insensitively, as the daemon does, and the kept level
 * takes the spelling now on offer.
 */
export function keptEffort(current: EffortLevel, offered: readonly string[]): EffortLevel {
  if (current === null) return null;
  const wanted = current.toLowerCase();
  return offered.find((level) => level.toLowerCase() === wanted) ?? null;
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
): [level: EffortLevel, choose: (level: EffortLevel) => void] {
  const [held, setHeld] = useState<EffortLevel>(null);
  const level = keptEffort(held, efforts);
  if (level !== held) setHeld(level);
  return [level, setHeld];
}
