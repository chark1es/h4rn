import { describe, expect, it, vi } from "vitest";

import { createMockTransport } from "./mock";

/** Sends one request to the demo daemon and returns its `Ok` body. */
function harness() {
  const replies = new Map<number, unknown>();
  const transport = createMockTransport("default");
  transport.connect({
    onOpen: () => {},
    onMessage: (data) => {
      const frame = JSON.parse(data) as { kind: string; id?: number; result?: { Ok?: unknown } };
      if (frame.kind === "response" && frame.id !== undefined) {
        replies.set(frame.id, frame.result?.Ok);
      }
    },
    onClose: () => {},
    onError: () => {},
  });
  let next = 1;
  const request = async (body: Record<string, unknown>) => {
    const id = next++;
    transport.send(JSON.stringify({ id, body }));
    await vi.waitFor(() => expect(replies.has(id)).toBe(true));
    return replies.get(id);
  };
  return { request, close: () => transport.close() };
}

describe("the demo daemon's routed model lists", () => {
  it("lists the catalogue of the key the harness uses", async () => {
    const { request, close } = harness();
    // The demo routes Codex on its second key ("cheap") once it is on.
    await request({
      type: "set_proxy_harness_override",
      profile_id: "prx_mock",
      harness: "codex",
      enabled: true,
      access_key: "k1",
    });
    const cheap = await request({
      type: "list_proxy_models",
      profile_id: "prx_mock",
      access_key: "k1",
    });
    const main = await request({
      type: "list_proxy_models",
      profile_id: "prx_mock",
      access_key: "k0",
    });
    const listed = (await request({ type: "list_harness_models", harness: "codex" })) as {
      catalogs: { models: { id: string }[]; source: Record<string, unknown> }[];
    };
    const ids = (reply: unknown) =>
      (reply as { catalog: { models: { id: string }[] } }).catalog.models.map((model) => model.id);
    const codex = listed.catalogs[0];
    expect(codex?.source).toEqual({ kind: "proxy", profile_id: "prx_mock", access_key: "k1" });
    expect(codex?.models.map((model) => model.id)).toEqual(ids(cheap));
    expect(ids(cheap)).not.toEqual(ids(main));
    close();
  });
});
