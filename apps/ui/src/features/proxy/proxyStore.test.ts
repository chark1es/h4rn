import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProxyModel, ProxyModelCatalog, ProxyProfile, ProxyProfileId } from "@/gen";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/lib/store/appStore", () => ({
  getClient: () => ({ request }),
  useApp: () => undefined,
}));

import {
  getProxyState,
  loadProxyModels,
  proxyModelsFor,
  proxyOverrideFor,
  resetProxyStoreForTests,
  setHarnessOverride,
} from "./proxyStore";

function model(id: string): ProxyModel {
  return {
    id,
    display_name: null,
    shape: "open_ai",
    source: "open_ai",
    alias_of: null,
    owned_by: null,
    context_length: null,
    max_output_tokens: null,
    fork_enriched: false,
  };
}

function profile(overrides: Partial<ProxyProfile> = {}): ProxyProfile {
  return {
    id: "proxy_a" as ProxyProfileId,
    name: "Home proxy",
    base_url: "https://proxy.example",
    default: true,
    has_management_key: true,
    has_api_key: true,
    harnesses: [],
    capabilities: null,
    ...overrides,
  };
}

function catalog(profileId: ProxyProfileId, models: ProxyModel[]): ProxyModelCatalog {
  return {
    profile_id: profileId,
    models,
    aliases_merged: true,
    fetched_at: "2026-11-13T00:00:00.000Z",
  };
}

describe("proxy harness overrides", () => {
  beforeEach(() => resetProxyStoreForTests());

  it("finds the first profile with an enabled toggle for the harness", () => {
    resetProxyStoreForTests({
      profiles: [
        profile({
          id: "proxy_a",
          harnesses: [
            {
              harness: "codex",
              enabled: false,
              verified: false,
              note: null,
              config_path: "",
              preview: [],
            },
          ],
        }),
        profile({
          id: "proxy_b",
          harnesses: [
            {
              harness: "codex",
              enabled: true,
              verified: true,
              note: null,
              config_path: "",
              preview: [],
            },
          ],
        }),
      ],
    });
    const active = proxyOverrideFor("codex");
    expect(active?.profile.id).toBe("proxy_b");
    expect(proxyOverrideFor("claude_code")).toBeNull();
  });

  it("lists only the active profile's catalogue models", () => {
    resetProxyStoreForTests({
      profiles: [
        profile({
          id: "proxy_a",
          harnesses: [
            {
              harness: "claude_code",
              enabled: true,
              verified: true,
              note: null,
              config_path: "",
              preview: [],
            },
          ],
        }),
      ],
      catalogs: {
        proxy_a: catalog("proxy_a", [model("claude-opus"), model("claude-sonnet")]),
      },
    });
    expect(proxyModelsFor("claude_code").map((entry) => entry.id)).toEqual([
      "claude-opus",
      "claude-sonnet",
    ]);
    expect(proxyModelsFor("codex")).toEqual([]);
  });

  it("has no models before the catalogue arrives", () => {
    resetProxyStoreForTests({
      profiles: [
        profile({
          id: "proxy_a",
          harnesses: [
            {
              harness: "codex",
              enabled: true,
              verified: true,
              note: null,
              config_path: "",
              preview: [],
            },
          ],
        }),
      ],
    });
    expect(proxyModelsFor("codex")).toEqual([]);
  });
});

describe("proxy harness override toggles", () => {
  beforeEach(() => {
    request.mockReset();
    resetProxyStoreForTests({
      profiles: [
        profile({
          id: "proxy_a",
          harnesses: [
            {
              harness: "claude_code",
              enabled: false,
              verified: true,
              note: null,
              config_path: "",
              preview: [],
            },
          ],
        }),
      ],
    });
  });

  it("flips immediately, then adopts the daemon's projection", async () => {
    const saved = profile({
      id: "proxy_a",
      harnesses: [
        {
          harness: "claude_code",
          enabled: true,
          verified: true,
          note: "Routed",
          config_path: "",
          preview: [],
        },
      ],
    });
    request.mockResolvedValue({ type: "proxy_profile", profile: saved });

    const call = setHarnessOverride("proxy_a", "claude_code", true);
    // Optimistic: the switch is already on before the round trip finishes.
    expect(getProxyState().profiles[0]?.harnesses[0]?.enabled).toBe(true);
    await call;

    expect(request).toHaveBeenCalledWith({
      type: "set_proxy_harness_override",
      profile_id: "proxy_a",
      harness: "claude_code",
      enabled: true,
    });
    // The toggle carries no model: h4rn never picks one for the harness.
    expect(request.mock.calls[0]?.[0]).not.toHaveProperty("default_model");
    expect(getProxyState().profiles[0]?.harnesses[0]?.note).toBe("Routed");
    expect(getProxyState().overridesSaving["proxy_a:claude_code"]).toBe(false);
    expect(getProxyState().saveError).toBeNull();
  });

  it("rolls the toggle back when the daemon rejects the write", async () => {
    request.mockRejectedValue(new Error("no credential store"));

    const call = setHarnessOverride("proxy_a", "claude_code", true);
    expect(getProxyState().profiles[0]?.harnesses[0]?.enabled).toBe(true);
    await call;

    expect(getProxyState().profiles[0]?.harnesses[0]?.enabled).toBe(false);
    expect(getProxyState().saveError?.message).toContain("no credential store");
    expect(getProxyState().overridesSaving["proxy_a:claude_code"]).toBe(false);
  });
});

describe("proxy model catalogues", () => {
  beforeEach(() => {
    request.mockReset();
    resetProxyStoreForTests({ profiles: [profile()] });
  });

  it("reads the cached catalogue, and re-reads the proxy only on refresh", async () => {
    request.mockResolvedValue({
      type: "proxy_models",
      catalog: catalog("proxy_a", [model("m1")]),
    });
    await loadProxyModels("proxy_a");
    await loadProxyModels("proxy_a", { refresh: true });
    expect(request.mock.calls.map((call) => call[0])).toEqual([
      { type: "list_proxy_models", profile_id: "proxy_a", refresh: false },
      { type: "list_proxy_models", profile_id: "proxy_a", refresh: true },
    ]);
    expect(getProxyState().catalogs.proxy_a?.models.map((entry) => entry.id)).toEqual(["m1"]);
  });
});
