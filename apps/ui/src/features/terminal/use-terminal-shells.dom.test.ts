// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TerminalShell } from "@/gen";
import type { ReinClient } from "@/lib/client/client";
import { SHELLS_TIMEOUT_MS, useTerminalShells } from "./use-terminal-shells";

type Pending = {
  resolve: (shells: TerminalShell[]) => void;
  reject: (error: Error) => void;
  options: unknown;
};

/** A client whose `terminal_shells` requests wait until the test settles them. */
function fakeClient() {
  const pending: Pending[] = [];
  const client = {
    request: (_body: unknown, options: unknown) =>
      new Promise((resolve, reject) => {
        pending.push({
          resolve: (shells) => resolve({ type: "terminal_shells", shells }),
          reject,
          options,
        });
      }),
  } as unknown as ReinClient;
  return { client, pending };
}

const zsh: TerminalShell = { id: "zsh", name: "zsh", path: "/bin/zsh", args: [], default: true };

describe("useTerminalShells", () => {
  it("runs a refresh asked for during a request that then fails", async () => {
    const { client, pending } = fakeClient();
    const { result } = renderHook(() => useTerminalShells(client, "host_1"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.options).toEqual({ timeoutMs: SHELLS_TIMEOUT_MS });
    expect(SHELLS_TIMEOUT_MS).toBe(5_000);

    // The connection comes back (or the menu opens) twice while the first
    // request is still out: nothing is sent yet.
    act(() => {
      result.current.refresh();
      result.current.refresh();
    });
    expect(pending).toHaveLength(1);

    // The first request times out; exactly one more request follows.
    await act(async () => {
      pending[0]?.reject(new Error("timed out"));
    });
    expect(result.current.failed).toBe(true);
    expect(pending).toHaveLength(2);

    await act(async () => {
      pending[1]?.resolve([zsh]);
    });
    expect(result.current.shells).toEqual([zsh]);
    expect(result.current.failed).toBe(false);
    expect(pending).toHaveLength(2);
  });

  it("drops an answer for a previous host and its queued refresh", async () => {
    const { client, pending } = fakeClient();
    const { result, rerender } = renderHook(({ host }) => useTerminalShells(client, host), {
      initialProps: { host: "host_1" },
    });
    act(() => result.current.refresh());
    rerender({ host: "host_2" });
    expect(pending).toHaveLength(2);

    await act(async () => {
      pending[0]?.resolve([zsh]);
    });
    // host_1's answer neither shows nor sends host_1's queued refresh.
    expect(result.current.shells).toBeNull();
    expect(pending).toHaveLength(2);
  });
});
