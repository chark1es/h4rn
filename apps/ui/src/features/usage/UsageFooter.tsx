import { useTranslation } from "react-i18next";

import { useIsPhone } from "@/hooks/use-media-query";
import { formatCost, formatTokens } from "@/lib/format";
import { useApp } from "@/lib/store/appStore";

import { firstToken, formatPercent, formatRate, formatSpan } from "./presentation";
import { useUsage } from "./usageStore";

/**
 * The quiet footer under the composer: the thread's totals so far.
 *
 * The summary holds every finished turn; a live tick holds only the turn
 * running now. While a turn runs the two are added, so the numbers move
 * without dropping what earlier turns spent. A tick from a turn that already
 * ended is ignored: its counters are in the summary by then, and showing it
 * instead froze the footer on that turn (often "0 tokens", since Claude
 * reports a turn's tokens only when it ends). The context bar appears only
 * when the proxy catalogue reported a window for this model.
 */
export function UsageFooter({ threadId }: { threadId: string }) {
  const summary = useApp((state) => state.threads[threadId]);
  const tick = useUsage((state) => state.live[threadId]);
  const isPhone = useIsPhone();
  const { t } = useTranslation("usage");

  if (!summary) return null;
  const done = summary.usage;
  const running = summary.active_turn_id;
  const live = tick && running && (tick.run_id === null || tick.run_id === running) ? tick : null;
  const turn = live?.usage;

  const total =
    done.input_tokens + done.output_tokens + (turn ? turn.input_tokens + turn.output_tokens : 0);
  const cost = done.cost_micros + (turn?.cost_micros ?? 0);
  const tps = live?.tps ?? done.tps;
  const ttft = live?.ttft_ms ?? summary.ttft_ms ?? 0;
  const active = done.duration_ms + (live?.elapsed_ms ?? 0);
  const filled = summary.context_fill_percent ?? null;

  return (
    <div className="q-usage-foot q-num">
      <span>{t("footer.tokens", { tokens: formatTokens(total) })}</span>
      <span>{t("footer.cost", { cost: formatCost(cost) })}</span>
      <span>{t("footer.rate", { rate: formatRate(tps) })}</span>
      {isPhone ? null : <span>{t("footer.ttft", { time: firstToken(ttft) })}</span>}
      {isPhone ? null : <span>{t("footer.active", { duration: formatSpan(active) })}</span>}
      {isPhone ? null : <span className="grow" />}
      {filled !== null ? (
        <span>
          <span className="q-ctxbar" aria-hidden>
            <i style={{ width: `${filled}%` }} />
          </span>
          {t("footer.context", { percent: formatPercent(filled) })}
        </span>
      ) : null}
    </div>
  );
}
