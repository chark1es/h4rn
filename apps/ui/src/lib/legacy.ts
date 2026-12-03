/**
 * Names left over from before the rename to rein (ADR-066).
 *
 * rein was called h4rn up to 1.3. Settings, credentials and links that 1.x
 * stored or printed carry over, and the app, daemons and relay update at
 * different times, so the view still reads, and in a few places sends, the
 * old names. Every one of them lives here; `crates/rein-protocol/src/legacy.rs`
 * holds the Rust side.
 */

/** The app's URL scheme. */
export const SCHEME = "rein";

/**
 * The scheme 1.x registered and printed in pairing links and QR codes
 * (`h4rn://pair`, `h4rn://connect`) and used for its OAuth redirect. Accepted.
 */
export const LEGACY_SCHEME = "h4rn";

/** The phone's OAuth redirect. */
export const MOBILE_REDIRECT = `${SCHEME}://callback`;

/**
 * The phone's 1.x OAuth redirect. A 1.x relay compares redirects exactly
 * against its configured list, which names only this one, and refuses
 * `rein://callback`; the phone then signs in with this redirect. Both schemes
 * are registered, so the provider's redirect comes back either way.
 */
export const LEGACY_MOBILE_REDIRECT = `${LEGACY_SCHEME}://callback`;

/** Whether a parsed URL's `protocol` (`"rein:"`) is one of the app's schemes. */
export function isAppProtocol(protocol: string): boolean {
  const scheme = protocol.toLowerCase();
  return scheme === `${SCHEME}:` || scheme === `${LEGACY_SCHEME}:`;
}

/**
 * The DPoP proof headers the view sends to a relay. Sent under the 1.x names
 * on purpose: a 1.x relay's CORS preflight allows only `x-h4rn-*`, so a
 * browser could not reach it with `x-rein-*`, and a 2.x relay accepts both.
 */
export const PROOF_HEADERS = {
  proof: "x-h4rn-proof",
  timestamp: "x-h4rn-timestamp",
  nonce: "x-h4rn-nonce",
} as const;

/** The relay's linked-machines filter marker; a 1.x relay sends only the legacy name. */
export const MACHINES_FILTER_HEADERS = ["x-rein-machine-filter", "x-h4rn-machine-filter"] as const;

/** Reads the machines filter marker under either name. */
export function machinesFilter(headers: Headers): string | null {
  for (const name of MACHINES_FILTER_HEADERS) {
    const value = headers.get(name);
    if (value !== null) return value;
  }
  return null;
}

const KEY_PREFIX = "rein";
const LEGACY_KEY_PREFIX = "h4rn";

/**
 * The 1.x name of a storage or secret key (`rein.token` → `h4rn.token`,
 * `rein:issues:…` → `h4rn:issues:…`), or null for a key 1.x never had.
 */
export function legacyKey(key: string): string | null {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const rest = key.slice(KEY_PREFIX.length);
  return rest.startsWith(".") || rest.startsWith(":") ? LEGACY_KEY_PREFIX + rest : null;
}

/** The rein name of a 1.x key, or null when `key` is not one. */
export function currentKey(key: string): string | null {
  if (!key.startsWith(LEGACY_KEY_PREFIX)) return null;
  const rest = key.slice(LEGACY_KEY_PREFIX.length);
  return rest.startsWith(".") || rest.startsWith(":") ? KEY_PREFIX + rest : null;
}

/**
 * Renames every `h4rn.*` / `h4rn:*` entry in one Web Storage area to its
 * `rein` name. A value already stored under the rein name wins and the
 * legacy one is dropped; a legacy entry is removed only after its copy was
 * written. Returns how many entries were carried over.
 */
export function migrateStorageArea(storage: Storage): number {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null && currentKey(key) !== null) keys.push(key);
  }
  let moved = 0;
  for (const legacy of keys) {
    const key = currentKey(legacy);
    const value = storage.getItem(legacy);
    if (key === null || value === null) continue;
    try {
      if (storage.getItem(key) === null) {
        storage.setItem(key, value);
        moved += 1;
      }
      storage.removeItem(legacy);
    } catch {
      // A full or locked store keeps the legacy entry for the next start.
    }
  }
  return moved;
}

/**
 * Carries 1.x settings in `localStorage` and `sessionStorage` over. Runs once,
 * first thing at boot, before any module reads a setting.
 */
export function migrateLegacyStorage(): void {
  if (typeof window === "undefined") return;
  for (const area of ["localStorage", "sessionStorage"] as const) {
    try {
      migrateStorageArea(window[area]);
    } catch {
      // A storage policy that blocks access leaves nothing to migrate.
    }
  }
}

/** The IndexedDB database 1.x kept web secrets in. */
export const LEGACY_SECRET_DB = "h4rn-secrets";

/** The OS keychain service 1.x desktop apps stored secrets under. */
export const LEGACY_KEYCHAIN_SERVICE = "h4rn";

/** The keychain entry releases before ADR-038 kept connect credentials in. */
export const OLDEST_KEYCHAIN_SERVICE = "h4rn-connect";
