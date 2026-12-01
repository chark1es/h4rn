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
import type { MachineHost, MachineSummary } from "@/gen";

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
