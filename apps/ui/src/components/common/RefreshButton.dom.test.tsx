// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "@/lib/i18n";
import { RefreshButton } from "./RefreshButton";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const button = () => screen.getByRole("button");
const phase = () => button().getAttribute("data-phase");

/** Lets pending promises and the minimum spin settle. */
async function flush(ms = 500) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("RefreshButton", () => {
  it("spins, then says Refreshed, then rests", async () => {
    render(<RefreshButton onRefresh={async () => true} />);
    fireEvent.click(button());
    expect(phase()).toBe("busy");
    await flush();
    expect(phase()).toBe("done");
    expect(screen.getByRole("status").textContent).toBe("Refreshed");
    await flush(2_000);
    expect(phase()).toBe("idle");
  });

  it("never says Refreshed when the refresh reports a failure", async () => {
    render(<RefreshButton onRefresh={async () => false} />);
    fireEvent.click(button());
    await flush();
    expect(phase()).toBe("idle");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("never says Refreshed when the refresh throws", async () => {
    render(
      <RefreshButton
        onRefresh={async () => {
          throw new Error("offline");
        }}
      />,
    );
    fireEvent.click(button());
    await flush();
    expect(phase()).toBe("idle");
  });

  it("waits for the caller's busy flag and honours its failed flag", async () => {
    function Harness() {
      const [busy, setBusy] = useState(false);
      const [failed, setFailed] = useState(false);
      return (
        <>
          <RefreshButton onRefresh={() => setBusy(true)} busy={busy} failed={failed} />
          <button
            type="button"
            onClick={() => {
              setFailed(true);
              setBusy(false);
            }}
          >
            finish with error
          </button>
        </>
      );
    }
    render(<Harness />);
    const refresh = screen.getAllByRole("button")[0] as HTMLButtonElement;
    fireEvent.click(refresh);
    await flush();
    // The work is still running: keep spinning.
    expect(refresh.getAttribute("data-phase")).toBe("busy");
    fireEvent.click(screen.getByRole("button", { name: "finish with error" }));
    await flush(0);
    expect(refresh.getAttribute("data-phase")).toBe("idle");
  });

  it("ignores clicks while a refresh runs, and an old timer never ends a newer one", async () => {
    // A caller that only starts work: `busy` flips on and, for the first two
    // attempts, off again before the minimum spin is over.
    function Harness() {
      const [busy, setBusy] = useState(false);
      return (
        <>
          <RefreshButton onRefresh={() => setBusy(true)} busy={busy} />
          <button type="button" onClick={() => setBusy(false)}>
            finish
          </button>
        </>
      );
    }
    render(<Harness />);
    const refresh = screen.getAllByRole("button")[0] as HTMLButtonElement;
    const finish = screen.getByRole("button", { name: "finish" });
    const state = () => refresh.getAttribute("data-phase");

    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(refresh);
      await flush(100);
      fireEvent.click(finish);
      await flush(500);
      expect(state()).toBe("done");
    }

    // A third, slow attempt: no earlier timer may return it to rest, and a
    // click while it runs starts nothing.
    fireEvent.click(refresh);
    await flush(100);
    expect(state()).toBe("busy");
    await flush(3_000);
    expect(state()).toBe("busy");
    fireEvent.click(finish);
    await flush(500);
    expect(state()).toBe("done");
  });
});
