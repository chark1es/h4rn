// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineHost, MachineSummary } from "@/gen";
import {
  machineAdmitted,
  noteMachineSwitch,
  noteMachines,
  noteReadSettled,
  resetSwitchGate,
  restartSwitchGateForTests,
} from "./switchGate";

function machine(id: string, mainOn: boolean): MachineSummary {
  const main: MachineHost = {
    id: `${id}-host`,
    name: id,
    kind: "host",
    distro: null,
    enabled: mainOn,
  };
  // A distro's switch never decides whether the machine may be dialed.
  const distro: MachineHost = {
    id: `${id}-wsl`,
    name: "Ubuntu",
    kind: "wsl",
    distro: "Ubuntu",
    enabled: !mainOn,
  };
  return {
    id,
    name: id,
    online: true,
    last_seen: null,
    daemon_device_id: `daemon-${id}`,
    hosts: [main, distro],
    addresses: [],
  };
}

beforeEach(() => {
  window.localStorage.clear();
  restartSwitchGateForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("dialing a saved machine at start", () => {
  it("waits for the first machine read, then refuses a machine switched off elsewhere", async () => {
    let answered = false;
    const admitted = machineAdmitted("atlas").then((ok) => {
      answered = true;
      return ok;
    });
    await Promise.resolve();
    expect(answered).toBe(false);

    noteMachines([machine("atlas", false), machine("orion", true)]);

    expect(await admitted).toBe(false);
    expect(await machineAdmitted("orion")).toBe(true);
  });

  it("uses the last answer this device saw when Connect cannot be reached", async () => {
    noteMachines([machine("atlas", false)]);
    // The app closes and starts again with Connect down.
    restartSwitchGateForTests();
    noteReadSettled();

    expect(await machineAdmitted("atlas")).toBe(false);
    // A machine never seen off may still be reached on a direct path.
    expect(await machineAdmitted("orion")).toBe(true);
  });

  it("stops waiting for a read that hangs and falls back to that answer", async () => {
    noteMachines([machine("atlas", false)]);
    restartSwitchGateForTests();
    vi.useFakeTimers();

    const admitted = machineAdmitted("atlas", 1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await admitted).toBe(false);
  });

  it("follows this device's own switch once Connect saved it", async () => {
    noteMachines([machine("atlas", true)]);
    noteMachineSwitch("atlas", false);
    expect(await machineAdmitted("atlas")).toBe(false);

    noteMachineSwitch("atlas", true);
    restartSwitchGateForTests();
    noteReadSettled();
    expect(await machineAdmitted("atlas")).toBe(true);
  });

  it("forgets the account's switches on sign-out", async () => {
    noteMachines([machine("atlas", false)]);
    resetSwitchGate();
    restartSwitchGateForTests();
    noteReadSettled();

    expect(await machineAdmitted("atlas")).toBe(true);
  });
});
