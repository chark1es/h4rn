/**
 * Fractional order keys for the Pinned and Active sections (ADR-056), ported
 * from T3 Code's `packages/shared/src/pinOrderKey.ts`.
 *
 * Keys are lowercase `a`-`z` strings compared as plain strings; a smaller key
 * sorts higher. A key never ends in `a`, so there is always room to put
 * another key before it. The daemon refuses any other shape.
 */
const DIGITS = "abcdefghijklmnopqrstuvwxyz";

function isValidOrderKey(key: string): boolean {
  if (key.length === 0) return false;
  for (const char of key) {
    if (!DIGITS.includes(char)) return false;
  }
  return key.at(-1) !== DIGITS[0];
}

/** Midpoint of two digit strings read as fractions in (0, 1); "" is the open bound. */
function midpoint(a: string, b: string): string {
  // i18n-ignore-next-line: a programming error, never shown; callers check the order first
  if (b !== "" && a >= b) throw new Error("orderKey midpoint: bounds out of order");
  if (b !== "") {
    let n = 0;
    while ((a.charAt(n) || DIGITS[0]) === b.charAt(n)) n += 1;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a === "" ? 0 : DIGITS.indexOf(a.charAt(0));
  const digitB = b === "" ? DIGITS.length : DIGITS.indexOf(b.charAt(0));
  if (digitB - digitA > 1) return DIGITS.charAt(Math.round((digitA + digitB) / 2));
  if (b.length > 1) return b.charAt(0);
  return DIGITS.charAt(digitA) + midpoint(a.slice(1), "");
}

/**
 * A key that sorts strictly between two neighbours; `null` bounds mean the
 * top or the bottom of the keyed run. Null when a neighbour's key is corrupt
 * or the two are out of order.
 */
export function orderKeyBetween(before: string | null, after: string | null): string | null {
  const a = before ?? "";
  const b = after ?? "";
  if (a !== "" && !isValidOrderKey(a)) return null;
  if (b !== "" && !isValidOrderKey(b)) return null;
  if (b !== "" && a >= b) return null;
  return midpoint(a, b);
}

/**
 * The key for a newly pinned thread, at the top of the pinned run: before the
 * smallest existing key, or a fresh key when there is none. Null when the
 * smallest key is corrupt; the caller then sends no key.
 */
export function topOfRunOrderKey(keys: Iterable<string | null | undefined>): string | null {
  let first: string | null = null;
  for (const key of keys) {
    if (key == null) continue;
    if (first === null || key < first) first = key;
  }
  return orderKeyBetween(null, first);
}

/**
 * `count` keys spread evenly through the key space, in order, each leaving
 * room before it (T3's `generateSpreadPinOrderKeys`). Used to rewrite a
 * section when a neighbour has no key or the keys have run out of room.
 */
export function spreadOrderKeys(count: number): string[] {
  let width = 2;
  let space = DIGITS.length ** width;
  while (space <= (count + 1) * 2) {
    width += 1;
    space *= DIGITS.length;
  }
  const step = space / (count + 1);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let value = Math.round(step * (i + 1));
    // A key never ends in the smallest digit, so there is room before it.
    if (value % DIGITS.length === 0) value += 1;
    let key = "";
    for (let digit = 0; digit < width; digit += 1) {
      key = DIGITS.charAt(value % DIGITS.length) + key;
      value = Math.floor(value / DIGITS.length);
    }
    keys.push(key);
  }
  return keys;
}

export type OrderAssignment = { id: string; orderKey: string };

/**
 * The key writes that put `movedId` where it sits in `orderedIds` (T3's
 * `planPinnedReorder`). One write when both neighbours have keys with room
 * between them; otherwise every listed row gets a fresh, evenly spread key.
 * `keysById` also holds rows that are not listed (a search hides them);
 * their keys are kept free, and only listed rows are written.
 */
export function planReorder(input: {
  orderedIds: readonly string[];
  keysById: ReadonlyMap<string, string | null | undefined>;
  movedId: string;
}): OrderAssignment[] {
  const { orderedIds, keysById, movedId } = input;
  const listed = new Set(orderedIds);
  const reserved = new Set(
    [...keysById].flatMap(([id, key]) => (!listed.has(id) && key != null ? [key] : [])),
  );
  const at = orderedIds.indexOf(movedId);
  if (at === -1) return [];
  const beforeId = at > 0 ? orderedIds[at - 1] : null;
  const afterId = at < orderedIds.length - 1 ? orderedIds[at + 1] : null;
  const beforeKey = beforeId != null ? (keysById.get(beforeId) ?? null) : null;
  const afterKey = afterId != null ? (keysById.get(afterId) ?? null) : null;
  if ((beforeId == null || beforeKey != null) && (afterId == null || afterKey != null)) {
    let key = orderKeyBetween(beforeKey, afterKey);
    while (key !== null && reserved.has(key)) key = orderKeyBetween(key, afterKey);
    if (key !== null) return [{ id: movedId, orderKey: key }];
  }
  const keys = spreadOrderKeys(orderedIds.length + reserved.size)
    .filter((key) => !reserved.has(key))
    .slice(0, orderedIds.length);
  return orderedIds.flatMap((id, index) => {
    const key = keys[index] as string;
    return keysById.get(id) === key ? [] : [{ id, orderKey: key }];
  });
}
