import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

/** A desktop shell whose OS keychain is a map keyed `service/account`. */
function stubDesktopKeychain(entries: Record<string, string>, refuseWrites = false) {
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
});
