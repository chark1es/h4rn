import { useCallback, useEffect, useRef, useState } from "react";

import type { TerminalShell } from "@/gen";
import type { H4rnClient } from "@/lib/client/client";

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
 * whenever the shell menu opens or the connection comes back, so a shell
 * installed while the panel is open shows up (the daemon caches its answer
 * briefly, so this is cheap). The current list stays on screen until a newer
 * answer replaces it; only the latest request's answer is kept, and a failed
 * refresh keeps the list it already had.
 *
 * A daemon that predates `terminal_shells` (or an offline one) fails the
 * request; with no list yet the panel offers only the host default.
 */
export function useTerminalShells(client: H4rnClient, host: string) {
  const [state, setState] = useState<ShellsState>({ host, shells: null, failed: false });
  /** Bumped per request; only the latest request's answer is kept. */
  const generation = useRef(0);

  const load = useCallback(() => {
    generation.current += 1;
    const mine = generation.current;
    client
      .request({ type: "terminal_shells", host })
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
      });
  }, [client, host]);

  useEffect(() => {
    load();
    return () => {
      // A host change or unmount drops whatever is still in flight.
      generation.current += 1;
    };
  }, [load]);

  const current = state.host === host ? state : { host, shells: null, failed: false };

  return { shells: current.shells, failed: current.failed, refresh: load };
}
