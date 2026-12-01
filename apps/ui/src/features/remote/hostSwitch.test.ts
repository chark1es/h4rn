import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  restarts: 0,
  toasts: [] as { variant?: string; title?: string; description?: string }[],
}));

vi.mock("@/lib/store/appStore", () => ({
  pushToast: (toast: { title?: string; description?: string }) => host.toasts.push(toast),
  restartConnection: () => {
    host.restarts += 1;
  },
  navigate: vi.fn(),
  getState: () => ({ connection: { status: "online" } }),
}));

import type { MachineHost, MachineSummary } from "@/gen";
import { hostEnabled, machineEnabled, mainHost, withHostEnabled } from "@/lib/host-switch";
import type { ActiveRemote } from "./active";
import {
  activateMachine,
  getRemoteState,
  refresh,
  refreshMachines,
  remoteStore,
  setHostEnabled,
} from "./remoteStore";
import { setConnectClient } from "./session";

function hostRow(id: string, name: string, kind: "host" | "wsl", enabled = true): MachineHost {
  return { id, name, kind, distro: kind === "wsl" ? name : null, enabled };
}

const ATLAS: MachineSummary = {
  id: "machine-atlas",
  name: "atlas",
  online: true,
  last_seen: null,
  daemon_device_id: "daemon-atlas",
  hosts: [hostRow("host-atlas", "atlas", "host"), hostRow("host-ubuntu", "Ubuntu", "wsl")],
  addresses: ["relay:http://relay.test"],
};

const ACTIVE: ActiveRemote = {
  connectUrl: "http://relay.test",
  machineId: ATLAS.id,
  machineName: ATLAS.name,
  daemonNoiseKey: "key",
  addresses: ATLAS.addresses,
  online: true,
  relay: true,
};

function fakeClient(machines: MachineSummary[] = [ATLAS]) {
  return {
    connectUrl: "http://relay.test",
    device: { id: "desktop" },
    user: { id: "user-1", email: null, display_name: "Dev", avatar_url: null },
    me: vi.fn(async () => ({
      user: { id: "user-1", email: null, display_name: "Dev", avatar_url: null },
      devices: [{ id: "desktop" }],
    })),
    machines: vi.fn(async () => machines),
    linkedMachines: vi.fn(async () => ({ supported: true, machines })),
    listPairings: vi.fn(async () => []),
    setHostEnabled: vi.fn(async (_machine: string, hostId: string, enabled: boolean) => {
      const row = machines.flatMap((machine) => machine.hosts).find((row) => row.id === hostId);
      return { ...(row as MachineHost), enabled };
    }),
  };
}

function signedIn(connected: boolean) {
  remoteStore.setState({
    ...remoteStore.getState(),
    phase: "signed_in",
    connectUrl: "http://relay.test",
    user: { id: "user-1", email: null, display_name: "Dev", avatar_url: null },
    machines: [ATLAS],
    linkedMachines: [ATLAS],
    linkedSupported: true,
    active: connected ? ACTIVE : null,
    activeMachineId: connected ? ATLAS.id : null,
    busy: null,
    error: null,
  });
}

function stateHost(id: string): MachineHost | undefined {
  return getRemoteState()
    .machines.flatMap((machine) => machine.hosts)
    .find((row) => row.id === id);
}

beforeEach(() => {
  host.restarts = 0;
  host.toasts = [];
});

afterEach(() => {
  setConnectClient(null);
});

describe("host switch helpers", () => {
  it("reads a host from an older server as on", () => {
    expect(hostEnabled({})).toBe(true);
    expect(hostEnabled({ enabled: false })).toBe(false);
  });

  it("finds the daemon's own host, inside WSL too", () => {
    expect(mainHost(ATLAS)?.id).toBe("host-atlas");
    const insideWsl = { hosts: [hostRow("d", "Debian", "wsl"), hostRow("u", "Ubuntu", "wsl")] };
    expect(mainHost(insideWsl)?.id).toBe("d");
    expect(machineEnabled({ hosts: [] })).toBe(true);
  });

  it("only the main host decides whether a machine can be reached", () => {
    expect(machineEnabled(withHostEnabled(ATLAS, "host-ubuntu", false))).toBe(true);
    expect(machineEnabled(withHostEnabled(ATLAS, "host-atlas", false))).toBe(false);
    // Switching one host leaves the others as they were.
    const off = withHostEnabled(ATLAS, "host-atlas", false);
    expect(off.hosts.find((row) => row.id === "host-ubuntu")?.enabled).toBe(true);
  });
});

describe("switching a host", () => {
  it("moves at once and keeps the answer Connect saved", async () => {
    signedIn(false);
    const client = fakeClient();
    setConnectClient(client as never);

    const pending = setHostEnabled(ATLAS.id, "host-ubuntu", false);
    expect(stateHost("host-ubuntu")?.enabled).toBe(false);
    expect(await pending).toBe(true);

    expect(client.setHostEnabled).toHaveBeenCalledWith(ATLAS.id, "host-ubuntu", false);
    expect(stateHost("host-ubuntu")?.enabled).toBe(false);
    expect(stateHost("host-atlas")?.enabled).toBe(true);
    expect(host.restarts).toBe(0);
  });

  it("moves back with a toast when Connect refuses", async () => {
    signedIn(false);
    const client = fakeClient();
    client.setHostEnabled = vi.fn(async () => {
      throw Object.assign(new Error("the machine has no such host"), {
        code: "host_not_found",
        status: 404,
      });
    });
    setConnectClient(client as never);

    const saved = await setHostEnabled(ATLAS.id, "host-ubuntu", false);

    expect(saved).toBe(false);
    expect(stateHost("host-ubuntu")?.enabled).toBe(true);
    expect(host.toasts.at(-1)).toMatchObject({
      variant: "error",
      title: "Couldn’t disable Ubuntu.",
      description: "the machine has no such host",
    });
  });

  it("disconnects from the machine whose main host was switched off", async () => {
    signedIn(true);
    setConnectClient(fakeClient() as never);

    expect(await setHostEnabled(ATLAS.id, "host-atlas", false)).toBe(true);

    expect(getRemoteState().active).toBeNull();
    expect(getRemoteState().activeMachineId).toBeNull();
    expect(host.restarts).toBe(1);
    expect(host.toasts.at(-1)?.title).toBe("atlas is disabled, so h4rn disconnected from it.");
  });

  it("stays connected when only a distro is switched off", async () => {
    signedIn(true);
    setConnectClient(fakeClient() as never);

    await setHostEnabled(ATLAS.id, "host-ubuntu", false);

    expect(getRemoteState().activeMachineId).toBe(ATLAS.id);
    expect(host.restarts).toBe(0);
  });
});

describe("a host switched off elsewhere", () => {
  it("refuses to connect to a machine whose main host is off", async () => {
    signedIn(false);
    remoteStore.setState({
      ...remoteStore.getState(),
      machines: [withHostEnabled(ATLAS, "host-atlas", false)],
    });
    const client = fakeClient();
    setConnectClient(client as never);

    expect(await activateMachine(ATLAS.id)).toBe(false);

    expect(getRemoteState().activeMachineId).toBeNull();
    expect(client.me).not.toHaveBeenCalled();
    expect(host.restarts).toBe(0);
    expect(host.toasts.at(-1)?.title).toBe(
      "atlas is disabled. Enable it in Settings → Hosts & devices to connect.",
    );
  });

  it("disconnects when another device switched off the connected machine", async () => {
    signedIn(true);
    setConnectClient(fakeClient([withHostEnabled(ATLAS, "host-atlas", false)]) as never);

    expect(await refreshMachines()).toBe(true);

    expect(stateHost("host-atlas")?.enabled).toBe(false);
    expect(getRemoteState().activeMachineId).toBeNull();
    expect(host.restarts).toBe(1);
  });

  it("does not resume a saved machine that was switched off", async () => {
    signedIn(true);
    setConnectClient(fakeClient([withHostEnabled(ATLAS, "host-atlas", false)]) as never);

    expect(await refresh()).toBe(true);

    expect(getRemoteState().active).toBeNull();
    expect(host.restarts).toBe(1);
  });

  it("keeps a switch this device just flipped while Connect has not answered", async () => {
    signedIn(false);
    const client = fakeClient();
    let answer: (row: MachineHost) => void = () => undefined;
    client.setHostEnabled = vi.fn(
      () =>
        new Promise<MachineHost>((resolve) => {
          answer = resolve;
        }),
    );
    setConnectClient(client as never);

    const pending = setHostEnabled(ATLAS.id, "host-ubuntu", false);
    // A background read that started before the change answers first.
    await refreshMachines();
    expect(stateHost("host-ubuntu")?.enabled).toBe(false);

    answer(hostRow("host-ubuntu", "Ubuntu", "wsl", false));
    expect(await pending).toBe(true);
    expect(stateHost("host-ubuntu")?.enabled).toBe(false);
  });
});
