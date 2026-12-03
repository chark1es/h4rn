import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A 2.0 phone signing in through a 1.x relay (ADR-066). The 1.x relay
 * compares redirects exactly against its list, which names only
 * `h4rn://callback`, and refuses `rein://callback` before opening the
 * provider.
 */

const relay = vi.hoisted(() => ({
  allowed: [] as string[],
  starts: [] as string[],
  refusal: "redirect_uri_not_allowed",
}));

vi.mock("@/lib/store/appStore", () => ({
  pushToast: vi.fn(),
  navigate: vi.fn(),
  getState: () => ({ connection: { status: "offline" } }),
  restartConnection: vi.fn(),
}));

vi.mock("./connect", async (original) => ({
  ...(await original<typeof import("./connect")>()),
  deviceRegistration: vi.fn(async (kind: string, name: string) => ({
    name,
    kind,
    proof_public_key: "proof",
    noise_static_public_key: "noise",
    platform: "ios",
    machine_name: null,
  })),
  readCredentials: vi.fn(async () => null),
  startLogin: vi.fn(async (_url: string, _provider: string, redirect: string) => {
    relay.starts.push(redirect);
    if (!relay.allowed.includes(redirect)) {
      throw Object.assign(new Error("redirect_uri is not registered for this provider"), {
        code: relay.refusal,
        hint: null,
      });
    }
    return { provider: "orbit", authorize_url: "https://id.example/authorize", state: "s1" };
  }),
}));

import { getRemoteState, remoteStore, signIn } from "./remoteStore";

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

const opened: string[] = [];
let session: Storage;

function stubPhone() {
  session = memoryStorage();
  vi.stubGlobal("window", {
    localStorage: memoryStorage(),
    sessionStorage: session,
    navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
    location: { origin: "tauri://localhost", pathname: "/", search: "", assign: vi.fn() },
    history: { replaceState: vi.fn() },
    addEventListener: vi.fn(),
    __TAURI_INTERNALS__: {
      invoke: vi.fn(async (command: string, args: { url?: string }) => {
        if (command === "plugin:opener|open_url" && args.url) opened.push(args.url);
        return null;
      }),
    },
  });
}

function pendingRedirect(): string | null {
  const raw = session.getItem("rein.remote.pending-login");
  return raw === null ? null : (JSON.parse(raw) as { redirectUri: string }).redirectUri;
}

beforeEach(() => {
  relay.starts = [];
  relay.refusal = "redirect_uri_not_allowed";
  opened.length = 0;
  stubPhone();
  remoteStore.setState({
    ...remoteStore.getState(),
    phase: "signed_out",
    connectUrl: "https://relay.test",
    error: null,
    busy: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("phone sign-in redirect", () => {
  it("falls back to h4rn://callback when a 1.x relay refuses rein://callback", async () => {
    relay.allowed = ["h4rn://callback"];
    await signIn("orbit");
    expect(relay.starts).toEqual(["rein://callback", "h4rn://callback"]);
    expect(opened).toEqual(["https://id.example/authorize"]);
    // Completion sends the redirect the relay accepted.
    expect(pendingRedirect()).toBe("h4rn://callback");
    expect(getRemoteState().error).toBeNull();
  });

  it("uses rein://callback with a 2.x relay", async () => {
    relay.allowed = ["rein://callback", "h4rn://callback"];
    await signIn("orbit");
    expect(relay.starts).toEqual(["rein://callback"]);
    expect(pendingRedirect()).toBe("rein://callback");
  });

  it("does not retry other refusals", async () => {
    relay.allowed = [];
    relay.refusal = "provider_unknown";
    await signIn("orbit");
    expect(relay.starts).toEqual(["rein://callback"]);
    expect(getRemoteState().phase).toBe("error");
  });

  it("reports the refusal when neither redirect is allowed", async () => {
    relay.allowed = [];
    await signIn("orbit");
    expect(relay.starts).toEqual(["rein://callback", "h4rn://callback"]);
    expect(getRemoteState().phase).toBe("error");
    expect(opened).toEqual([]);
  });
});
