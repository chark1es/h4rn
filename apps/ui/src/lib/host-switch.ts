/**
 * The account-wide host switch (ADR-057).
 *
 * Connect stores one switch per host, WSL distributions included, and every
 * signed-in device reads the same answer. A switched-off host drops out of the
 * host menus, the online count and the pickers; only Settings → Hosts lists it,
 * so it can be switched back on. A machine whose main host is off cannot be
 * connected to, so its other hosts are unreachable too while it stays off.
 *
 * Connect servers and daemons older than the switch do not send `enabled`, so
 * a missing value reads as on.
 */
import type { HostId, HostSummary, MachineHost, MachineSummary } from "@/gen";

/** Whether a host is switched on. A missing field (an older server) is on. */
export function hostEnabled(host: { enabled?: boolean | null }): boolean {
  return host.enabled !== false;
}

/**
 * The machine's main host: the daemon's own host. That is the first
 * `kind = host` entry, or the first entry for a daemon that runs inside WSL and
 * so reports itself as a distribution. Mirrors `MachineSummary::main_host`.
 */
export function mainHost(machine: Pick<MachineSummary, "hosts">): MachineHost | null {
  return machine.hosts.find((host) => host.kind === "host") ?? machine.hosts[0] ?? null;
}

/** Whether a machine can be connected to: its main host is switched on. */
export function machineEnabled(machine: Pick<MachineSummary, "hosts">): boolean {
  const main = mainHost(machine);
  return main === null || hostEnabled(main);
}

/** The machine with one host's switch set, leaving every other host alone. */
export function withHostEnabled(
  machine: MachineSummary,
  hostId: string,
  enabled: boolean,
): MachineSummary {
  if (!machine.hosts.some((host) => host.id === hostId)) return machine;
  return {
    ...machine,
    hosts: machine.hosts.map((host) => (host.id === hostId ? { ...host, enabled } : host)),
  };
}

/**
 * Connect's switches for one machine, keyed by how the daemon names a host:
 * its kind and name. Connect hosts have their own ids, so this is the match
 * the daemon uses too (`HostInventory::apply_switches`).
 */
export type HostSwitches = Readonly<Record<string, boolean>>;

function switchKey(wsl: boolean, name: string): string {
  return `${wsl ? "wsl" : "host"}:${name}`;
}

/** Connect's answer for every host of one machine. */
export function machineSwitches(machine: Pick<MachineSummary, "hosts">): HostSwitches {
  return Object.fromEntries(
    machine.hosts.map((host) => [switchKey(host.kind === "wsl", host.name), hostEnabled(host)]),
  );
}

/**
 * The daemon's host list with Connect's switches applied.
 *
 * The daemon applies the same switches, but only once it has re-read Connect;
 * until then its list can still offer a host switched off a moment ago, or
 * mark one off that was just switched back on. Connect's answer wins wherever
 * it names the host, so no picker offers a switched-off host in between. A
 * host Connect does not list keeps the daemon's own answer.
 */
export function withConnectSwitches(
  hosts: readonly HostSummary[],
  switches: HostSwitches | undefined,
): Record<HostId, HostSummary> {
  return Object.fromEntries(
    hosts.map((host) => {
      const connect = switches?.[switchKey(host.platform.startsWith("wsl:"), host.name)];
      const enabled = connect ?? hostEnabled(host);
      return [host.host_id, enabled === host.enabled ? host : { ...host, enabled }];
    }),
  );
}

/**
 * News from the remote store for whoever keeps the daemon's host list.
 *
 * The remote store owns Connect's machine list; the app store owns the
 * daemon's hosts. They meet here rather than importing each other.
 */
type HostSwitchNews =
  | { kind: "switches"; switches: Record<string, HostSwitches> }
  | { kind: "stale" };

const hostSwitchListeners = new Set<(news: HostSwitchNews) => void>();

export function onHostSwitchNews(listener: (news: HostSwitchNews) => void): () => void {
  hostSwitchListeners.add(listener);
  return () => hostSwitchListeners.delete(listener);
}

/** Connect's switches for every machine on the account changed. */
export function publishHostSwitches(switches: Record<string, HostSwitches>): void {
  for (const listener of hostSwitchListeners) listener({ kind: "switches", switches });
}

/** A switch this device flipped was saved; the daemon's list is worth re-reading. */
export function publishHostListStale(): void {
  for (const listener of hostSwitchListeners) listener({ kind: "stale" });
}
