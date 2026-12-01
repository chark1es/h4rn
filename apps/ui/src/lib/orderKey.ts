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
