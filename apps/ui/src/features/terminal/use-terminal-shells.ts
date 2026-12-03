import { useCallback, useEffect, useRef, useState } from "react";

import type { TerminalShell } from "@/gen";
import type { ReinClient } from "@/lib/client/client";

/**
 * How long to wait for the list. A daemon answers from a cache or soon after
 * its own 2 s `wsl.exe` limit; one that predates `terminal_shells` cannot
 * parse the request and never answers its id, so the default request timeout
 * would leave the panel waiting 10 s.
 */
export const SHELLS_TIMEOUT_MS = 5_000;

type ShellsState = {
  host: string;
  /** Detected shells, default first; `null` until the daemon answers. */
  shells: TerminalShell[] | null;
  failed: boolean;
};

/**
 * The shells installed on `host` (ADR-063).
 *
 * Asked when the panel mounts, and again by `refresh`, which the panel calls
 * whenever the shell menu opens, the phone's "+" opens the default, or the
 * connection comes back, so a shell installed while the panel is open shows
 * up (the daemon caches its answer briefly, so this is cheap). At most one
 * request is in flight: refreshes asked for while one is pending are folded
 * into exactly one more request once it settles, so a refresh asked for on
 * reconnect is never lost to a request that then fails. The current list
 * stays on screen until a newer answer replaces it, a failed refresh keeps
 * it, and an answer for a previous host is dropped.
 *
 * A daemon that predates `terminal_shells` (or an offline one) fails the
 * request within {@link SHELLS_TIMEOUT_MS}; with no list yet the panel
 * offers only the host default.
 */
export function useTerminalShells(client: ReinClient, host: string) {
  const [state, setState] = useState<ShellsState>({ host, shells: null, failed: false });
  /** Bumped per host (and on unmount); answers from an older one are dropped. */
  const generation = useRef(0);
  const inFlight = useRef(false);
  /** A refresh was asked for while a request was in flight. */
  const again = useRef(false);

  const load = useCallback(() => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    const run = () => {
      inFlight.current = true;
      const mine = generation.current;
      client
        .request({ type: "terminal_shells", host }, { timeoutMs: SHELLS_TIMEOUT_MS })
        .then((response) => {
          if (generation.current !== mine) return;
          setState({ host, shells: response.shells, failed: false });
        })
        .catch(() => {
          if (generation.current !== mine) return;
          setState((previous) =>
            previous.host === host && previous.shells
              ? previous
              : { host, shells: null, failed: true },
          );
        })
        .finally(() => {
          if (generation.current !== mine) return;
          inFlight.current = false;
          if (again.current) {
            again.current = false;
            run();
          }
        });
    };
    run();
  }, [client, host]);

  useEffect(() => {
    load();
    return () => {
      // A host change or unmount drops whatever is still in flight.
      generation.current += 1;
      inFlight.current = false;
      again.current = false;
    };
  }, [load]);

  const current = state.host === host ? state : { host, shells: null, failed: false };

  return { shells: current.shells, failed: current.failed, refresh: load };
}
