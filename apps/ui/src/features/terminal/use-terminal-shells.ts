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
 * The shells installed on `host` (ADR-063), asked once per host.
 *
 * A daemon that predates `terminal_shells` (or an offline one) fails the
 * request; `retry` asks again, and the panel calls it when the shell menu
 * opens or the connection comes back. Until then the panel offers only the
 * host default.
 */
export function useTerminalShells(client: H4rnClient, host: string) {
  const [state, setState] = useState<ShellsState>({ host, shells: null, failed: false });
  /** Bumped per request; only the latest request's answer is kept. */
  const generation = useRef(0);
  const loading = useRef(false);

  const load = useCallback(() => {
    generation.current += 1;
    const mine = generation.current;
    loading.current = true;
    client
      .request({ type: "terminal_shells", host })
      .then((response) => {
        if (generation.current !== mine) return;
        setState({ host, shells: response.shells, failed: false });
      })
      .catch(() => {
        if (generation.current !== mine) return;
        setState({ host, shells: null, failed: true });
      })
      .finally(() => {
        if (generation.current === mine) loading.current = false;
      });
  }, [client, host]);

  useEffect(() => {
    load();
    return () => {
      // A host change or unmount drops whatever is still in flight.
      generation.current += 1;
      loading.current = false;
    };
  }, [load]);

  const current = state.host === host ? state : { host, shells: null, failed: false };
  const failed = current.failed;

  const retry = useCallback(() => {
    if (failed && !loading.current) load();
  }, [failed, load]);

  return { shells: current.shells, failed, retry };
}
