import { remoteSessionKey, SecureTransport } from "@/lib/client/secure";
import type { TransportFactory } from "@/lib/client/types";

import { pathsFor, readActiveRemote } from "./active";
import { mintRelayUrlFor } from "./session";
import { machineAdmitted, noteMachineRefused } from "./switchGate";

/**
 * Builds the secure transport for the machine selected in Settings → Hosts.
 *
 * The direct/tailnet addresses are static and come from `/v1/machines`; the
 * relay URL is minted fresh for every reconnect because its access token and
 * DPoP proof are short-lived.
 */
export function createRemoteTransportFactory(): TransportFactory {
  return (context) => {
    const active = readActiveRemote();
    return new SecureTransport(context, {
      remote: active
        ? {
            daemonPublic: active.daemonNoiseKey,
            machineId: active.machineId,
            paths: pathsFor(active),
            sessionKey: remoteSessionKey(active.machineId),
          }
        : null,
      // A machine switched off for the account is never dialed, not even on
      // a direct path, and a cold start waits for Connect's answer first.
      admit: active
        ? async () => {
            const admitted = await machineAdmitted(active.machineId);
            if (!admitted) noteMachineRefused(active.machineId);
            return admitted;
          }
        : null,
      mintRelayUrl: async () => {
        const current = readActiveRemote();
        if (!current?.relay) return null;
        try {
          return await mintRelayUrlFor(current.machineId);
        } catch {
          // A direct path may still be reachable while the relay is down.
          return null;
        }
      },
    });
  };
}
