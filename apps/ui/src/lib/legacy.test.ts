import { describe, expect, it } from "vitest";

import {
  currentKey,
  isAppProtocol,
  legacyKey,
  machinesFilter,
  migrateStorageArea,
  PROOF_HEADERS,
} from "./legacy";

function memoryStorage(entries: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(entries));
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

describe("names from h4rn 1.x", () => {
  it("maps storage keys both ways", () => {
    expect(legacyKey("rein.token")).toBe("h4rn.token");
    expect(legacyKey("rein:issues:hidden-projects")).toBe("h4rn:issues:hidden-projects");
    expect(legacyKey("reinvent")).toBeNull();
    expect(currentKey("h4rn.remote.credentials")).toBe("rein.remote.credentials");
    expect(currentKey("h4rnish")).toBeNull();
    expect(currentKey("other")).toBeNull();
  });

  it("carries 1.x settings over without overwriting newer ones", () => {
    const storage = memoryStorage({
      "h4rn.theme": "dark",
      "h4rn:issues:hidden-projects": "[1]",
      "h4rn.locale": "ja",
      "rein.locale": "es",
      unrelated: "x",
    });
    expect(migrateStorageArea(storage)).toBe(2);
    expect(storage.getItem("rein.theme")).toBe("dark");
    expect(storage.getItem("rein:issues:hidden-projects")).toBe("[1]");
    expect(storage.getItem("rein.locale")).toBe("es");
    expect(storage.getItem("h4rn.theme")).toBeNull();
    expect(storage.getItem("h4rn.locale")).toBeNull();
    expect(storage.getItem("unrelated")).toBe("x");
    // A second start has nothing left to move.
    expect(migrateStorageArea(storage)).toBe(0);
  });

  it("keeps a legacy entry whose copy could not be written", () => {
    const storage = memoryStorage({ "h4rn.theme": "dark" });
    storage.setItem = () => {
      throw new Error("quota");
    };
    expect(migrateStorageArea(storage)).toBe(0);
    expect(storage.getItem("h4rn.theme")).toBe("dark");
  });

  it("accepts both deep-link schemes", () => {
    expect(isAppProtocol("rein:")).toBe(true);
    expect(isAppProtocol("h4rn:")).toBe(true);
    expect(isAppProtocol("H4RN:")).toBe(true);
    expect(isAppProtocol("https:")).toBe(false);
  });

  it("sends the proof headers every relay version allows", () => {
    expect(Object.values(PROOF_HEADERS).every((name) => name.startsWith("x-h4rn-"))).toBe(true);
  });

  it("reads the machine filter marker under either name", () => {
    expect(machinesFilter(new Headers({ "x-rein-machine-filter": "linked" }))).toBe("linked");
    expect(machinesFilter(new Headers({ "x-h4rn-machine-filter": "linked" }))).toBe("linked");
    expect(machinesFilter(new Headers())).toBeNull();
  });
});
