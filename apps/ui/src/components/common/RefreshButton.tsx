import { CheckIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

type Phase = "idle" | "busy" | "done";

/** A refresh that answers too fast to see still spins for this long. */
const MIN_SPIN_MS = 450;
/** How long "Refreshed" stays before the button returns to rest. */
const DONE_MS = 1_600;

/**
 * A Refresh button that shows what it is doing.
 *
 * While the work runs the icon spins and the label reads "Refreshing…"; when
 * it settles a check and "Refreshed" stay for a moment. Every label is laid
 * out in the same grid cell, so the button keeps the width of the longest one
 * and the row beside it never shifts. A failed refresh returns to rest: the
 * caller shows its own error where the data lives.
 */
export function RefreshButton({
  onRefresh,
  label,
  variant = "secondary",
  disabled = false,
  busy = false,
  className,
}: {
  onRefresh: () => Promise<unknown> | unknown;
  /**
   * The caller's own loading flag, for a refresh that only starts work (bumps
   * a key, kicks an effect). The button keeps spinning until it clears.
   */
  busy?: boolean;
  /** The resting label; defaults to "Refresh". */
  label?: string;
  variant?: "secondary" | "ghost";
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("common");
  const [phase, setPhase] = useState<Phase>("idle");
  // Bumped when `onRefresh` settles; the effect below waits for `busy` too.
  const [settled, setSettled] = useState(0);
  const mounted = useRef(true);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const run = async () => {
    if (phase === "busy") return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    setPhase("busy");
    const started = Date.now();
    let ok = true;
    try {
      await onRefresh();
    } catch {
      ok = false;
    }
    const wait = MIN_SPIN_MS - (Date.now() - started);
    if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait));
    if (!mounted.current) return;
    if (!ok) {
      setPhase("idle");
      return;
    }
    setSettled((count) => count + 1);
  };

  useEffect(() => {
    if (settled === 0 || busy) return;
    setPhase((current) => (current === "busy" ? "done" : current));
    timer.current = window.setTimeout(() => {
      if (mounted.current) setPhase("idle");
    }, DONE_MS);
  }, [settled, busy]);

  const rest = label ?? t("refresh");
  const Icon = phase === "done" ? CheckIcon : RefreshCwIcon;
  return (
    <>
      <button
        type="button"
        className={cn("q-btn", variant, className)}
        disabled={disabled && phase !== "busy"}
        aria-busy={phase === "busy" || undefined}
        data-phase={phase}
        onClick={() => void run()}
      >
        <Icon
          className={cn("q-icon s14", phase === "busy" && "q-spin")}
          strokeWidth={phase === "done" ? 2 : 1.5}
          aria-hidden
        />
        <span className="q-swap">
          <span className="q-swap-i" data-on={phase === "idle" || undefined}>
            {rest}
          </span>
          <span className="q-swap-i" data-on={phase === "busy" || undefined}>
            {t("refreshing")}
          </span>
          <span className="q-swap-i" data-on={phase === "done" || undefined}>
            {t("refreshed")}
          </span>
        </span>
      </button>
      <span className="sr-only" role="status">
        {phase === "done" ? t("refreshed") : ""}
      </span>
    </>
  );
}
