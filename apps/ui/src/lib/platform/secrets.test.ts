import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeIndexedDb, fakeIndexedDb } from "@/test/indexedDb";
import {
  deleteSecret,
  peekSecret,
  prepareSecrets,
  resetSecretStoreForTests,
  setSecret,
} from "./secrets";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function stubWindow(extra: Record<string, unknown> = {}): {
  local: Storage;
  session: Storage;
} {
  const local = memoryStorage();
  const session = memoryStorage();
  vi.stubGlobal("window", { localStorage: local, sessionStorage: session, ...extra });
  return { local, session };
}

beforeEach(() => {
  resetSecretStoreForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("platform secret store", () => {
  it("never puts a secret in localStorage or sessionStorage", async () => {
    const { local, session } = stubWindow();
    await setSecret("rein.token", "super-secret-token");
    await expect(prepareSecrets()).resolves.toBeUndefined();
    expect(local.length).toBe(0);
    expect(session.length).toBe(0);
    expect(peekSecret("rein.token")).toBe("super-secret-token");
  });

  it("migrates legacy browser storage and deletes the copy", async () => {
    const local = memoryStorage();
    local.setItem("rein.token", "legacy-token");
    local.setItem("rein.secure.identity", "legacy-identity");
    local.setItem("rein.theme", "dark");
    const session = memoryStorage();
    session.setItem("rein.remote.credentials", "legacy-credentials");
    vi.stubGlobal("window", { localStorage: local, sessionStorage: session });

    await prepareSecrets();

    expect(peekSecret("rein.token")).toBe("legacy-token");
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(peekSecret("rein.remote.credentials")).toBe("legacy-credentials");
    // Secret copies are gone; non-secret UI state is left alone.
    expect(local.getItem("rein.token")).toBeNull();
    expect(local.getItem("rein.secure.identity")).toBeNull();
    expect(local.getItem("rein.theme")).toBe("dark");
    expect(session.getItem("rein.remote.credentials")).toBeNull();
  });

  it("ingests boot query secrets and strips them from the address bar", async () => {
    const replaceState = vi.fn();
    const local = memoryStorage();
    const session = memoryStorage();
    vi.stubGlobal("window", {
      localStorage: local,
      sessionStorage: session,
      history: { replaceState },
      location: {
        href: "http://127.0.0.1:1420/t/abc?token=boot-token&pair=rein%3A%2F%2Fpair%3Fc%3D1&theme=dark",
      },
    });

    await prepareSecrets();

    expect(peekSecret("rein.token")).toBe("boot-token");
    expect(peekSecret("rein.secure.pairing-uri")).toBe("rein://pair?c=1");
    expect(replaceState).toHaveBeenCalledOnce();
    const [, , url] = replaceState.mock.calls[0] as [unknown, unknown, string];
    expect(url).not.toContain("token=");
    expect(url).not.toContain("pair=");
    expect(url).toContain("theme=dark");
    expect(local.length).toBe(0);
    expect(session.length).toBe(0);
  });
});

/**
 * A desktop shell whose OS keychain is a map keyed `service/account`.
 * `refuseDeletes` lists entries whose delete fails (for example a denied ACL
 * prompt after the app's signature changed).
 */
function stubDesktopKeychain(
  entries: Record<string, string>,
  refuseWrites = false,
  refuseDeletes = new Set<string>(),
) {
  const keychain = new Map(Object.entries(entries));
  const invoke = async (command: string, args: Record<string, string>) => {
    const id = `${args.service}/${args.account}`;
    if (command === "keychain_get") return keychain.get(id) ?? null;
    if (command === "keychain_set") {
      if (refuseWrites) throw new Error("locked");
      keychain.set(id, args.secret ?? "");
      return null;
    }
    if (command === "keychain_delete") {
      if (refuseDeletes.has(id)) throw new Error("denied");
      keychain.delete(id);
      return null;
    }
    throw new Error(`unexpected ${command}`);
  };
  stubWindow({
    __TAURI_INTERNALS__: { invoke },
    navigator: { userAgent: "Mozilla/5.0 (Macintosh)" },
    location: { href: "tauri://localhost/" },
    history: { replaceState: () => undefined },
  });
  return keychain;
}

describe("secrets h4rn 1.x stored", () => {
  it("moves a 1.x keychain entry to the rein name", async () => {
    const keychain = stubDesktopKeychain({
      "h4rn/h4rn.remote.credentials": "legacy-credentials",
      "h4rn/h4rn.token": "legacy-token",
    });
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBe("legacy-credentials");
    expect(peekSecret("rein.token")).toBe("legacy-token");
    expect(keychain.get("rein/rein.token")).toBe("legacy-token");
    expect(keychain.has("h4rn/h4rn.token")).toBe(false);
  });

  it("keeps the 1.x entry when the new write fails", async () => {
    const keychain = stubDesktopKeychain({ "h4rn/h4rn.token": "legacy-token" }, true);
    await prepareSecrets();
    expect(peekSecret("rein.token")).toBe("legacy-token");
    expect(keychain.get("h4rn/h4rn.token")).toBe("legacy-token");
  });

  it("prefers the rein entry and deletes both on sign-out", async () => {
    const keychain = stubDesktopKeychain({
      "rein/rein.token": "current",
      "h4rn/h4rn.token": "stale",
    });
    await prepareSecrets();
    expect(peekSecret("rein.token")).toBe("current");
    await deleteSecret("rein.token");
    expect(keychain.has("rein/rein.token")).toBe(false);
    expect(keychain.has("h4rn/h4rn.token")).toBe(false);
  });

  it("moves the pre-ADR-038 h4rn-connect entry", async () => {
    const keychain = stubDesktopKeychain({ "h4rn-connect/credentials": "oldest" });
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBe("oldest");
    expect(keychain.has("h4rn-connect/credentials")).toBe(false);
  });

  it("a sign-out removes the pre-ADR-038 entry the start could not delete", async () => {
    const refuseDeletes = new Set(["h4rn-connect/credentials"]);
    const keychain = stubDesktopKeychain(
      { "h4rn-connect/credentials": "oldest" },
      false,
      refuseDeletes,
    );
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBe("oldest");
    // The start copied it over but the keychain refused the delete.
    expect(keychain.get("h4rn-connect/credentials")).toBe("oldest");

    refuseDeletes.clear();
    await deleteSecret("rein.remote.credentials");
    expect(keychain.has("h4rn-connect/credentials")).toBe(false);

    resetSecretStoreForTests();
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBeNull();
  });
});

/** Stores `entries` the way 1.x did: AES-GCM records in `h4rn-secrets`. */
async function seedLegacyWebStore(
  idb: FakeIndexedDb,
  entries: Record<string, string>,
  options: { corrupt?: string[]; withoutKey?: boolean } = {},
): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const records = new Map<unknown, Record<string, unknown>>();
  for (const [name, value] of Object.entries(entries)) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = options.corrupt?.includes(name)
      ? new Uint8Array(32).buffer
      : await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
          key,
          new TextEncoder().encode(value),
        );
    records.set(name, { key: name, iv, data });
  }
  const meta = new Map<unknown, Record<string, unknown>>();
  if (!options.withoutKey) meta.set("wrap", { id: "wrap", key });
  idb.databases.set("h4rn-secrets", {
    stores: new Map([
      ["records", { keyPath: "key", rows: records }],
      ["meta", { keyPath: "id", rows: meta }],
    ]),
  });
}

describe("browser secrets h4rn 1.x stored", () => {
  let idb: FakeIndexedDb;

  beforeEach(() => {
    idb = fakeIndexedDb();
    vi.stubGlobal("indexedDB", idb.factory);
    stubWindow();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("moves every record to rein-secrets and then deletes h4rn-secrets", async () => {
    await seedLegacyWebStore(idb, {
      "h4rn.secure.identity": "legacy-identity",
      "h4rn.remote.credentials": "legacy-refresh",
    });
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(peekSecret("rein.remote.credentials")).toBe("legacy-refresh");
    expect([...(idb.rows("rein-secrets", "records")?.keys() ?? [])].sort()).toEqual([
      "rein.remote.credentials",
      "rein.secure.identity",
    ]);
    expect(idb.databases.has("h4rn-secrets")).toBe(false);

    // The copies are durable: a fresh page load reads them back.
    resetSecretStoreForTests();
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
  });

  it("keeps h4rn-secrets when the rein wrapping key cannot be created", async () => {
    await seedLegacyWebStore(idb, { "h4rn.secure.identity": "legacy-identity" });
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new Error("denied"));
    await prepareSecrets();
    // This page load still works from memory, and the only durable copy stays.
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(idb.databases.has("h4rn-secrets")).toBe(true);
    expect(idb.rows("h4rn-secrets", "records")?.size).toBe(1);
  });

  it("keeps h4rn-secrets when one record cannot be decrypted", async () => {
    await seedLegacyWebStore(
      idb,
      { "h4rn.secure.identity": "legacy-identity", "h4rn.remote.credentials": "unreadable" },
      { corrupt: ["h4rn.remote.credentials"] },
    );
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(peekSecret("rein.remote.credentials")).toBeNull();
    expect(idb.rows("rein-secrets", "records")?.has("rein.secure.identity")).toBe(true);
    expect(idb.databases.has("h4rn-secrets")).toBe(true);
  });

  it("keeps h4rn-secrets when its records cannot be read without a key", async () => {
    await seedLegacyWebStore(
      idb,
      { "h4rn.secure.identity": "legacy-identity" },
      { withoutKey: true },
    );
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBeNull();
    expect(idb.databases.has("h4rn-secrets")).toBe(true);
  });

  it("keeps h4rn-secrets when a rein write fails", async () => {
    await seedLegacyWebStore(idb, { "h4rn.secure.identity": "legacy-identity" });
    idb.failWrites("rein-secrets", "records");
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(idb.rows("rein-secrets", "records")?.size ?? 0).toBe(0);
    expect(idb.databases.has("h4rn-secrets")).toBe(true);
  });

  it("finishes the move on a later start once writes succeed", async () => {
    await seedLegacyWebStore(idb, { "h4rn.secure.identity": "legacy-identity" });
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new Error("denied"));
    await prepareSecrets();
    expect(idb.databases.has("h4rn-secrets")).toBe(true);

    resetSecretStoreForTests();
    await prepareSecrets();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(idb.rows("rein-secrets", "records")?.has("rein.secure.identity")).toBe(true);
    expect(idb.databases.has("h4rn-secrets")).toBe(false);
  });

  it("a sign-out after a failed move stays signed out on reload", async () => {
    await seedLegacyWebStore(idb, {
      "h4rn.remote.credentials": "legacy-refresh",
      "h4rn.secure.identity": "legacy-identity",
    });
    // The first start cannot store anything in rein-secrets, so h4rn-secrets stays.
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new Error("denied"));
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBe("legacy-refresh");
    expect(idb.databases.has("h4rn-secrets")).toBe(true);

    await deleteSecret("rein.remote.credentials");
    expect(idb.rows("h4rn-secrets", "records")?.has("h4rn.remote.credentials")).toBe(false);

    resetSecretStoreForTests();
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBeNull();
    // Other secrets still carry over.
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(idb.databases.has("h4rn-secrets")).toBe(false);
  });

  it("a sign-out the legacy store refuses is remembered and honoured on reload", async () => {
    await seedLegacyWebStore(idb, {
      "h4rn.remote.credentials": "legacy-refresh",
      "h4rn.secure.identity": "legacy-identity",
    });
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new Error("denied"));
    await prepareSecrets();
    idb.failWrites("h4rn-secrets", "records");

    await deleteSecret("rein.remote.credentials");
    // The record could not be deleted, so its name is remembered instead.
    expect(idb.rows("h4rn-secrets", "records")?.has("h4rn.remote.credentials")).toBe(true);
    expect(window.localStorage.getItem("rein.secrets.cleared-legacy")).toBe(
      JSON.stringify(["h4rn.remote.credentials"]),
    );

    resetSecretStoreForTests();
    await prepareSecrets();
    expect(peekSecret("rein.remote.credentials")).toBeNull();
    expect(peekSecret("rein.secure.identity")).toBe("legacy-identity");
    expect(idb.rows("rein-secrets", "records")?.has("rein.remote.credentials")).toBe(false);
    // Once the move finishes, the old database and the list are gone.
    expect(idb.databases.has("h4rn-secrets")).toBe(false);
    expect(window.localStorage.getItem("rein.secrets.cleared-legacy")).toBeNull();
  });

  it("clearing a secret also drops 1.x Web Storage copies", async () => {
    await prepareSecrets();
    window.localStorage.setItem("h4rn.remote.credentials", "stale");
    window.sessionStorage.setItem("rein.remote.credentials", "stale");
    await deleteSecret("rein.remote.credentials");
    expect(window.localStorage.getItem("h4rn.remote.credentials")).toBeNull();
    expect(window.sessionStorage.getItem("rein.remote.credentials")).toBeNull();
  });
});
