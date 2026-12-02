import { ClockIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { EntityAvatar } from "@/components/agent/EntityAvatar";
import { ChipSelect } from "@/components/common/ChipSelect";
import { PhoneLargeTitle, PhoneNavButton } from "@/components/shell/PhoneNav";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Tip } from "@/components/ui/tooltip";
import type {
  LimitStatus,
  UsageBucketPoint,
  UsageGroup,
  UsageReport,
  UsageScope,
  UsageSeries,
  UsageTotals,
} from "@/gen";
import { useIsPhone } from "@/hooks/use-media-query";
import { useNow } from "@/hooks/use-now";
import { harnessLabel, harnessSeed } from "@/lib/entities";
import { absoluteDateTime, absoluteTime, formatCost, formatTokens } from "@/lib/format";
import { formatNumber, i18n } from "@/lib/i18n";
import { navigate, useApp } from "@/lib/store/appStore";
import { cn } from "@/lib/utils";

import { AccountLimits, AccountLimitsChecked, AccountLimitsRemoteNote } from "./AccountLimits";
import { AutoResumeCards } from "./AutoResumeCard";
import {
  axisMoney,
  bucketLabel,
  bucketTotal,
  countdownPrecise,
  firstToken,
  formatPercent,
  formatRate,
  formatSpan,
  percent,
  seriesColor,
  tokenParts,
} from "./presentation";
import {
  type ChartMetric,
  type GroupKey,
  getUsageState,
  loadAccountLimitsIfStale,
  loadUsage,
  refreshAccountLimits,
  refreshUsage,
  selectedThread,
  setGroupBy,
  setMetric,
  setRange,
  setScope,
  setTableView,
  setView,
  type UsageView,
  usagePageOpened,
  useUsage,
} from "./usageStore";

const RANGES = ["today", "14d", "30d", "all"] as const;

const SCOPES: UsageScope[] = ["thread", "workspace", "machine", "global"];

const GROUPS: GroupKey[] = ["harness", "model"];

const METRICS: ChartMetric[] = ["tokens", "cost"];

const VIEWS: UsageView[] = ["activity", "limits"];

const SKELETON_STATS = ["tokens", "cost", "throughput", "first-token", "active", "runtime"];

function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const width = 56;
  const height = 18;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * width;
      const y = height - 2 - ((value - min) / (max - min || 1)) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg className="q-spark" viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Stat({
  label,
  value,
  unit,
  detail,
  spark,
}: {
  label: string;
  value: string;
  unit?: string | undefined;
  detail: string;
  spark?: number[] | undefined;
}) {
  return (
    <div className="q-stat">
      <div className="l">
        <span>{label}</span>
      </div>
      <div className="v num">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      <div className="d num">
        <span className="cap" title={detail}>
          {detail}
        </span>
        {spark ? <Spark values={spark} /> : null}
      </div>
    </div>
  );
}

function ScopePicker({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation("usage");
  const scope = useUsage((state) => state.query.scope);
  const thread = useApp((state) =>
    state.ui.selectedThreadId ? state.threads[state.ui.selectedThreadId] : undefined,
  );
  // Scopes that need a thread are offered only when one is open.
  const options = SCOPES.filter((key) => key === "global" || thread).map((key) => ({
    value: key,
    label: t(`scope.${key}`),
  }));
  return (
    <ChipSelect
      label={t("scope.label")}
      value={scope}
      options={options}
      onChange={setScope}
      className={cn("w-30", compact && "ms-auto me-2 phone:h-9")}
    />
  );
}

function RangePicker({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation("usage");
  const range = useUsage((state) => state.query.range);
  return (
    <SegmentedControl
      width={compact ? "full" : "auto"}
      aria-label={t("range.label")}
      value={range}
      onValueChange={(value) => {
        if (value) setRange(value as typeof range);
      }}
    >
      {RANGES.map((key) => (
        <SegmentedControlItem key={key} value={key}>
          {t(`range.${key}`)}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** Activity (what ran) or Limits (what is left), as T3 Code's Usage page splits them. */
function ViewSwitch({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation("usage");
  const view = useUsage((state) => state.query.view);
  return (
    <SegmentedControl
      width={compact ? "full" : "auto"}
      aria-label={t("view.label")}
      value={view}
      onValueChange={(value) => {
        if (value) setView(value as UsageView);
      }}
    >
      {VIEWS.map((key) => (
        <SegmentedControlItem key={key} value={key}>
          {t(`view.${key}`)}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** Refreshes whichever view is showing; in Limits it asks for a fresh read of every account. */
function RefreshButton() {
  const { t } = useTranslation("usage");
  const view = useUsage((state) => state.query.view);
  const busy = useUsage((state) =>
    state.query.view === "limits" ? state.accountLimitsLoading : state.reportLoading,
  );
  const label = view === "limits" ? t("accountLimits.refresh") : t("refresh");
  return (
    <Tip label={label}>
      <button
        type="button"
        className="q-btn secondary"
        aria-label={label}
        aria-busy={busy || undefined}
        onClick={view === "limits" ? refreshAccountLimits : refreshUsage}
      >
        <RefreshCwIcon
          className={cn("q-icon s14", busy && "q-spin")}
          strokeWidth={1.5}
          aria-hidden
        />
      </button>
    </Tip>
  );
}

function GroupPicker() {
  const { t } = useTranslation("usage");
  const groupBy = useUsage((state) => state.query.groupBy);
  return (
    <SegmentedControl
      aria-label={t("groupBy.label")}
      value={groupBy}
      onValueChange={(value) => {
        if (value) setGroupBy(value as typeof groupBy);
      }}
    >
      {GROUPS.map((key) => (
        <SegmentedControlItem key={key} value={key}>
          {t(`groupBy.${key}`)}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

function MetricPicker() {
  const { t } = useTranslation("usage");
  const metric = useUsage((state) => state.query.metric);
  return (
    <SegmentedControl
      aria-label={t("metric.label")}
      value={metric}
      onValueChange={(value) => {
        if (value) setMetric(value as typeof metric);
      }}
    >
      {METRICS.map((key) => (
        <SegmentedControlItem key={key} value={key}>
          {t(`metric.${key}`)}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

function seriesValue(point: UsageBucketPoint, metric: ChartMetric): number {
  return metric === "cost" ? point.totals.cost_micros / 1_000_000 : bucketTotal(point, metric);
}

/** Rounds up to 1, 2, 2.5 or 5 times a power of ten, so the axis reads 0 / 50k / 100k. */
function niceCeil(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

function UsageChart({ report, metric }: { report: UsageReport; metric: ChartMetric }) {
  const { t } = useTranslation("usage");
  const bucket = report.bucket;
  const labels = report.buckets.map((point) => bucketLabel(point, bucket));
  const totals = report.buckets.map((_, index) =>
    report.series.reduce((sum, series) => {
      const pointValue = series.points[index];
      return sum + (pointValue ? seriesValue(pointValue, metric) : 0);
    }, 0),
  );
  const max = niceCeil(Math.max(...totals, 1));
  const ticks = [max, max / 2, 0];

  if (report.buckets.length === 0) {
    return (
      <div className="q-empty" style={{ padding: "28px 0" }}>
        <p className="m-0">{t("chart.empty")}</p>
      </div>
    );
  }

  return (
    <div className="q-chart-wrap h-55">
      <div
        style={{
          display: "flex",
          alignItems: "flex-end",
          gap: 0,
          height: "100%",
          padding: "6px 0 24px 48px",
          position: "relative",
        }}
      >
        {ticks.map((tick) => (
          <span
            key={tick}
            className="num"
            style={{
              position: "absolute",
              left: 0,
              bottom: `calc(24px + ${(tick / max) * 190}px)`,
              width: 42,
              textAlign: "right",
              fontSize: 12,
              color: "var(--fg-3)",
              transform: "translateY(50%)",
            }}
          >
            {metric === "cost" ? axisMoney(tick) : formatTokens(tick)}
          </span>
        ))}
        {report.buckets.map((point, index) => {
          const total = totals[index] ?? 0;
          return (
            <div
              key={point.start}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "flex-end",
                height: "100%",
                position: "relative",
              }}
              title={t("chart.bar", {
                label: labels[index] ?? "",
                value:
                  metric === "cost" ? formatCost(point.totals.cost_micros) : formatTokens(total),
              })}
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "stretch",
                  width: report.buckets.length > 24 ? 10 : 20,
                  justifyContent: "flex-end",
                }}
              >
                {[...report.series].reverse().map((series, reverseIndex) => {
                  const seriesIndex = report.series.length - 1 - reverseIndex;
                  const seriesPoint = series.points[index];
                  const value = seriesPoint ? seriesValue(seriesPoint, metric) : 0;
                  if (value <= 0) return null;
                  return (
                    <div
                      key={series.key}
                      style={{
                        height: Math.max(1, (value / max) * 186),
                        background: seriesColor(series.key, seriesIndex),
                        borderRadius: reverseIndex === 0 ? "4px 4px 0 0" : 0,
                      }}
                    />
                  );
                })}
              </div>
              {index % 2 === 0 || index === report.buckets.length - 1 ? (
                <span
                  className="num"
                  style={{ fontSize: 12, color: "var(--fg-3)", position: "absolute", bottom: -18 }}
                >
                  {labels[index]}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Legend({ report }: { report: UsageReport }) {
  const label = (key: string) =>
    report.series_group_by === "harness" ? harnessLabel(key as never) : key;
  return (
    <div className="q-legend">
      {report.series.map((series: UsageSeries, index) => {
        const total = series.points.reduce(
          (sum, point) => sum + point.totals.input_tokens + point.totals.output_tokens,
          0,
        );
        return (
          <span key={series.key}>
            <i style={{ background: seriesColor(series.key, index) }} />
            {label(series.key)} <b className="num">{formatTokens(total)}</b>
          </span>
        );
      })}
    </div>
  );
}

function SeriesTable({ report, metric }: { report: UsageReport; metric: ChartMetric }) {
  const { t } = useTranslation("usage");
  const cell = (point: UsageBucketPoint | undefined): string => {
    if (!point) return metric === "cost" ? "—" : formatNumber(0);
    return metric === "cost"
      ? formatCost(point.totals.cost_micros)
      : formatTokens(point.totals.input_tokens + point.totals.output_tokens);
  };
  return (
    <table className="q-tbl">
      <thead>
        <tr>
          <th>{report.bucket === "hour" ? t("chart.hour") : t("chart.day")}</th>
          {report.series.map((series) => (
            <th key={series.key} className="r">
              {report.series_group_by === "harness"
                ? harnessLabel(series.key as never)
                : series.key}
            </th>
          ))}
          <th className="r">{t("chart.total")}</th>
        </tr>
      </thead>
      <tbody>
        {report.buckets.map((point, index) => {
          const rowTotal = report.series.reduce(
            (sum, series) =>
              sum + (series.points[index] ? bucketTotal(series.points[index], metric) : 0),
            0,
          );
          return (
            <tr key={point.start} className="hov">
              <td>{bucketLabel(point, report.bucket)}</td>
              {report.series.map((series) => (
                <td key={series.key} className="r num">
                  {cell(series.points[index])}
                </td>
              ))}
              <td className="r num">
                {metric === "cost" ? formatCost(rowTotal * 1_000_000) : formatTokens(rowTotal)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Breakdown({ report }: { report: UsageReport }) {
  const { t } = useTranslation("usage");
  const groupBy = useUsage((state) => state.query.groupBy);
  return (
    <div className="q-sec">
      <div className="q-sec-h">
        <h2>{t(`breakdown.title.${groupBy}`)}</h2>
        <span className="aside">{t("breakdown.aside")}</span>
      </div>
      {report.groups.length === 0 ? (
        <p className="q-faint" style={{ margin: 0, fontSize: 13 }}>
          {t("breakdown.empty")}
        </p>
      ) : (
        <table className="q-tbl">
          <thead>
            <tr>
              <th>{t(`breakdown.${groupBy}`)}</th>
              <th className="r">{t("breakdown.tokens")}</th>
              <th className="r">{t("breakdown.cost")}</th>
              <th className="r">{t("breakdown.tps")}</th>
              <th className="r">{t("breakdown.ttft")}</th>
              <th className="r">{t("breakdown.runs")}</th>
              <th className="r">{t("breakdown.active")}</th>
            </tr>
          </thead>
          <tbody>
            {report.groups.map((group: UsageGroup) => (
              <tr key={group.key} className="hov">
                <td>
                  {groupBy === "harness" ? (
                    <span className="q-cell-id">
                      <EntityAvatar
                        seed={harnessSeed("atlas", group.key as never)}
                        kind="harness"
                        label={group.key}
                        size={14}
                      />
                      {harnessLabel(group.key as never)}
                    </span>
                  ) : (
                    <span className="q-mono">{group.key}</span>
                  )}
                </td>
                <td className="r num">
                  {formatTokens(group.totals.input_tokens + group.totals.output_tokens)}
                </td>
                <td className={cn("r num", group.totals.cost_micros <= 0 && "q-faint")}>
                  {formatCost(group.totals.cost_micros)}
                </td>
                <td className="r num">{formatRate(group.totals.tps)}</td>
                <td className="r num">{firstToken(group.totals.ttft_ms)}</td>
                <td className="r num">{formatNumber(group.totals.turns)}</td>
                <td className="r num">{formatSpan(group.totals.active_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * Names the window a limit covers when its message does, else who reported it.
 * The provider's message is English; only the window it names is reworded.
 */
function limitWindow(limit: LimitStatus): string {
  const hours = limit.message?.match(/(\d+)[- ]hour/i);
  if (hours?.[1]) return i18n.t("usage:limits.window.hours", { count: Number(hours[1]) });
  const named = limit.message?.match(/\b(weekly|daily|monthly)\b/i)?.[1]?.toLowerCase();
  if (named === "weekly" || named === "daily" || named === "monthly") {
    return i18n.t(`usage:limits.window.${named}`);
  }
  return i18n.t(`usage:limits.source.${limit.source}`);
}

function LimitRow({ limit }: { limit: LimitStatus }) {
  const { t } = useTranslation("usage");
  const now = useNow(1_000);
  const thread = useApp((state) => (limit.thread_id ? state.threads[limit.thread_id] : undefined));
  const consumed = limit.limit > 0 ? percent(limit.consumed, limit.limit) : 0;
  const label =
    limit.limit > 0
      ? consumed >= 100
        ? t("limits.limitedAt", { percent: formatPercent(consumed) })
        : t("limits.used", { percent: formatPercent(consumed) })
      : t("limits.limited");
  const tone = consumed >= 100 ? "danger" : consumed >= 75 ? "warn" : "";
  const harness = limit.harness ?? thread?.harness ?? "claude_code";
  const host = thread?.host ?? limit.account ?? "h4rn";
  return (
    <div className="q-li" style={{ display: "block", padding: "10px 0" }}>
      <div className="flex justify-between mb-1.5">
        <span className="inline-flex items-center gap-1">
          <EntityAvatar
            seed={harnessSeed(host, harness)}
            kind="harness"
            label={harness}
            size={12}
          />
          {harnessLabel(harness)} · {limit.account ?? limit.provider ?? t("limits.account")}
          <span className="q-faint">{limitWindow(limit)}</span>
        </span>
        <span
          className={cn("num", tone ? `q-${tone}` : "")}
          style={{ fontSize: 12, fontWeight: 500 }}
        >
          {label}
        </span>
      </div>
      {/* No meter: account meters above show what is left, so a used-fill bar here would read backwards. */}
      <div className="q-faint num" style={{ fontSize: 12 }}>
        {limit.reset_at
          ? Date.parse(limit.reset_at) <= now
            ? t("limits.resetsNow")
            : t("limits.resets", {
                time: absoluteTime(limit.reset_at),
                countdown: countdownPrecise(limit.reset_at, now),
              })
          : (limit.message ?? t("limits.noReset"))}
      </div>
    </div>
  );
}

function LimitsPanel() {
  const { t } = useTranslation("usage");
  const limits = useUsage((state) => state.limits);
  const loading = useUsage((state) => state.limitsLoading);
  const error = useUsage((state) => state.limitsError);
  if (loading && !limits) {
    return (
      <div className="grid gap-2.5">
        <div className="q-skel" style={{ height: 10, width: "72%" }} />
        <div className="q-skel h-1.5" />
        <div className="q-skel" style={{ height: 10, width: "54%" }} />
      </div>
    );
  }
  if (error && !limits) {
    return (
      <p className="q-faint" style={{ fontSize: 12, margin: 0 }}>
        {t("limits.unavailable", { detail: error.hint ?? error.message })}
      </p>
    );
  }
  if (!limits || limits.limits.length === 0) {
    return (
      <p className="q-faint" style={{ fontSize: 12, margin: 0 }}>
        {t("limits.none")}
      </p>
    );
  }
  return (
    <div className="q-list">
      {limits.limits.slice(0, 6).map((limit) => (
        <LimitRow key={`${limit.thread_id ?? limit.account}:${limit.observed_at}`} limit={limit} />
      ))}
    </div>
  );
}

function ResetHistory() {
  const { t } = useTranslation("usage");
  const resets = useUsage((state) => state.resets);
  const loading = useUsage((state) => state.resetsLoading);
  if (loading && !resets) {
    return <div className="q-skel" style={{ height: 10, width: "60%" }} />;
  }
  if (!resets || resets.history.length === 0) return null;
  return (
    <div className="q-sec mt-6">
      <div className="q-sec-h">
        <h2>{t("resets.title")}</h2>
        <span className="aside">{t("resets.aside")}</span>
      </div>
      <table className="q-tbl">
        <thead>
          <tr>
            <th>{t("resets.observed")}</th>
            <th>{t("resets.harness")}</th>
            <th>{t("resets.account")}</th>
            <th>{t("resets.reset")}</th>
            <th>{t("resets.source")}</th>
          </tr>
        </thead>
        <tbody>
          {resets.history.slice(0, 10).map((item) => (
            <tr key={`${item.observed_at}:${item.account ?? ""}`} className="hov">
              <td className="num">{absoluteDateTime(item.observed_at)}</td>
              <td>{item.harness ? harnessLabel(item.harness) : "—"}</td>
              <td>{item.account ?? item.provider ?? "—"}</td>
              <td className="num">
                {item.reset_at ? absoluteDateTime(item.reset_at) : t("resets.unknown")}
              </td>
              <td className="q-faint">{t(`resets.sourceName.${item.source}`)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stats({ report, phone = false }: { report: UsageReport | null; phone?: boolean }) {
  const { t } = useTranslation("usage");
  const marginBottom = phone ? 0 : 32;
  if (!report) {
    return (
      <div className="q-stats" style={{ marginBottom }} aria-hidden>
        {(phone ? SKELETON_STATS.slice(0, 4) : SKELETON_STATS).map((key) => (
          <div className="q-stat" key={key}>
            <div className="q-skel" style={{ height: 9, width: 64 }} />
            <div className="q-skel h-4.5 w-21.5 mt-2.5" />
            <div className="q-skel h-2 w-12 mt-2" />
          </div>
        ))}
      </div>
    );
  }
  const totals = report.totals;
  const spark = (pick: (point: UsageTotals) => number) =>
    report.buckets.map((point) => pick(point.totals));
  const activeRatio = percent(totals.active_ms, totals.active_ms + totals.idle_ms);
  const tokenTotal = tokenParts(totals.input_tokens + totals.output_tokens);
  return (
    <div className="q-stats" style={{ marginBottom }}>
      <Stat
        label={t("stats.tokens")}
        value={tokenTotal.value}
        unit={tokenTotal.unit}
        detail={t("stats.tokensIn", { tokens: formatTokens(totals.input_tokens) })}
        spark={spark((point) => point.input_tokens + point.output_tokens)}
      />
      <Stat
        label={t("stats.cost")}
        value={formatCost(totals.cost_micros)}
        detail={t("stats.estimate")}
        spark={spark((point) => point.cost_micros / 1_000_000)}
      />
      <Stat
        label={t("stats.throughput")}
        value={formatRate(totals.tps)}
        unit={totals.tps > 0 ? t("stats.tokPerSec") : undefined}
        detail={t("stats.turns", { count: totals.turns })}
        spark={spark((point) => point.tps)}
      />
      <Stat
        label={t("stats.firstToken")}
        value={firstToken(totals.ttft_ms)}
        detail={t("stats.mean")}
        spark={spark((point) => point.ttft_ms)}
      />
      {phone ? null : (
        <Stat
          label={t("stats.active")}
          value={formatSpan(totals.active_ms)}
          detail={t("stats.activeShare", { percent: formatPercent(activeRatio) })}
        />
      )}
      {phone ? null : (
        <Stat
          label={t("stats.runtime")}
          value={formatSpan(totals.runtime_ms)}
          detail={t("stats.wallTime")}
          spark={spark((point) => point.wall_ms)}
        />
      )}
    </div>
  );
}

function ActiveIdle({ report }: { report: UsageReport }) {
  const { t } = useTranslation("usage");
  const active = report.totals.active_ms;
  const idle = report.totals.idle_ms;
  const activeWidth = percent(active, active + idle);
  return (
    <div className="q-sec" style={{ margin: 0 }}>
      <div className="q-sec-h">
        <h2>{t("activeIdle.title")}</h2>
      </div>
      <div className="q-split mt-1.5 mx-0 mb-2.5">
        <i style={{ flex: Math.max(activeWidth, 1), background: "var(--fg-2)" }} />
        <i style={{ flex: Math.max(100 - activeWidth, 1), background: "var(--fill-2)" }} />
      </div>
      <div className="num flex justify-between text-xs">
        <span>
          <b className="font-medium">{formatSpan(active)}</b>{" "}
          <span className="q-muted">
            {t("activeIdle.active", { percent: formatPercent(activeWidth) })}
          </span>
        </span>
        <span className="q-muted">{t("activeIdle.idle", { duration: formatSpan(idle) })}</span>
      </div>
      <p className="q-faint" style={{ fontSize: 12, margin: "10px 0 0", lineHeight: "17px" }}>
        {t("activeIdle.note")}
      </p>
    </div>
  );
}

function openResumeSettings(): void {
  navigate({ kind: "placeholder", surface: "settings", path: "/settings/resume" });
}

/** Limits a turn actually ran into, newest first, then when each one reset. */
function LimitHits() {
  const { t } = useTranslation("usage");
  return (
    <>
      <section className="q-sec mt-12" aria-labelledby="q-limit-hits">
        <div className="q-sec-h">
          <h2 id="q-limit-hits">{t("limits.title")}</h2>
          <button type="button" className="q-link text-xs" onClick={openResumeSettings}>
            {t("limits.settings")}
          </button>
        </div>
        <LimitsPanel />
      </section>
      <ResetHistory />
    </>
  );
}

function OfflineNote() {
  const { t } = useTranslation(["usage", "common"]);
  const status = useApp((state) => state.connection.status);
  if (status === "online") return null;
  return (
    <div className="q-resume mb-5">
      <span className="q-warn">
        <TriangleAlertIcon className="q-icon s20" strokeWidth={1.5} aria-hidden />
      </span>
      <div className="flex-1">
        <div className="font-semibold">{t("offline.title")}</div>
        <div className="q-muted mt-0.5 text-sm">{t(`offline.${status}`)}</div>
      </div>
      <button type="button" className="q-btn secondary" onClick={refreshUsage}>
        <RefreshCwIcon className="q-icon s14" strokeWidth={1.5} aria-hidden /> {t("common:retry")}
      </button>
    </div>
  );
}

function EmptyOrError({ report }: { report: UsageReport | null }) {
  const { t } = useTranslation(["usage", "common"]);
  const loading = useUsage((state) => state.reportLoading);
  const error = useUsage((state) => state.reportError);
  if (error && !report) {
    return (
      <div className="q-empty" style={{ padding: "28px 0" }}>
        <p className="m-0">{error.message}</p>
        <p className="q-faint" style={{ margin: "4px 0 12px" }}>
          {error.hint ?? t("error.hint")}
        </p>
        <button type="button" className="q-btn secondary" onClick={() => void loadUsage()}>
          {t("common:tryAgain")}
        </button>
      </div>
    );
  }
  if (!report && loading) {
    return (
      <div className="q-sec">
        <div className="q-skel h-55" />
      </div>
    );
  }
  return null;
}

export function UsagePage() {
  const { t } = useTranslation("usage");
  const isPhone = useIsPhone();
  const view = useUsage((state) => state.query.view);
  const report = useUsage((state) => state.report);
  const tableView = useUsage((state) => state.query.tableView);
  const metric = useUsage((state) => state.query.metric);
  const groupBy = useUsage((state) => state.query.groupBy);
  const scope = useUsage((state) => state.query.scope);
  const scopeId = useUsage((state) => state.query.scopeId);
  const thread = useApp((state) =>
    state.ui.selectedThreadId ? state.threads[state.ui.selectedThreadId] : undefined,
  );
  const connection = useApp((state) => state.connection.status);
  const accountLimitsLoading = useUsage((state) => state.accountLimitsLoading);

  // A direct link mounts the page before the handshake finishes; asking then
  // would surface a spurious "not connected" error, so wait for online.
  useEffect(() => {
    if (connection === "online") startPage();
  }, [connection]);

  useEffect(() => usagePageOpened(), []);

  useEffect(() => {
    if (scope === "global") return;
    const expected =
      scope === "thread"
        ? thread?.thread_id
        : scope === "workspace"
          ? thread?.workspace_path
          : thread?.host;
    if (!thread || expected !== scopeId) {
      if (thread) setScope(scope);
      else setScope("global");
    }
  }, [scope, scopeId, thread]);

  const limits = view === "limits";
  const context = thread
    ? scope === "workspace"
      ? thread.workspace_path
      : scope === "machine"
        ? thread.host
        : thread.title
    : t("allThreads");

  if (isPhone) {
    return (
      <main className="q-main" aria-label={t("title")}>
        <PhoneLargeTitle
          title={t("title")}
          actions={
            limits ? (
              <PhoneNavButton label={t("accountLimits.refresh")} onClick={refreshAccountLimits}>
                <RefreshCwIcon
                  className={cn("q-icon s22", accountLimitsLoading && "q-spin")}
                  strokeWidth={1.5}
                  aria-hidden
                />
              </PhoneNavButton>
            ) : (
              <ScopePicker compact />
            )
          }
        />
        <div className="q-ph-body">
          <div className="px-4 pb-2.5">
            <ViewSwitch compact />
          </div>
          {limits ? null : (
            <div className="px-4 pb-2.5">
              <RangePicker compact />
            </div>
          )}
          {limits ? <AccountLimitsRemoteNote phone /> : null}
          <OfflineNote />
          <AutoResumeCards compact />
          {limits ? (
            <>
              <AccountLimits phone />
              <div className="q-ph-gh">{t("limits.title")}</div>
              <div className="q-ph-group pt-1 px-4 pb-2.5">
                <LimitsPanel />
              </div>
            </>
          ) : (
            <>
              <div className="q-ph-group">
                <Stats report={report} phone />
              </div>
              <div className="q-ph-group py-3 px-4">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <GroupPicker />
                  <MetricPicker />
                </div>
                {report ? <UsageChart report={report} metric={metric} /> : null}
                {report ? <Legend report={report} /> : null}
                {!report ? <EmptyOrError report={report} /> : null}
              </div>
              <div className="q-ph-gh">{t(`breakdown.title.${groupBy}`)}</div>
              <div className="q-ph-group pt-1 px-4 pb-3">
                <Breakdown report={report ?? emptyReport()} />
              </div>
            </>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="q-main" aria-label={t("title")}>
      <header className="q-page-head">
        <h1>{t("title")}</h1>
        <span className="grow" />
        {limits ? null : <ScopePicker />}
        {limits ? null : <RangePicker />}
        <ViewSwitch />
        <RefreshButton />
      </header>

      <div className="q-page">
        <div className="q-wrap">
          <p className="q-faint" style={{ fontSize: 12, margin: "-8px 0 16px", minHeight: 16 }}>
            {limits ? <AccountLimitsChecked /> : context}
          </p>
          <OfflineNote />
          <AutoResumeCards />
          {limits ? (
            <>
              <AccountLimits />
              <LimitHits />
            </>
          ) : (
            <>
              <Stats report={report} />

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 300px",
                  gap: 40,
                  marginBottom: 36,
                }}
              >
                <div className="q-sec" style={{ margin: 0 }}>
                  <div className="q-sec-h">
                    <h2>
                      {t(
                        `chart.title.${metric}.${report?.bucket === "hour" ? "hour" : "day"}.${groupBy}`,
                      )}
                    </h2>
                    <button
                      type="button"
                      className="q-btn ghost q-inline-end"
                      style={{ height: 24 }}
                      onClick={() => setTableView(!tableView)}
                    >
                      {tableView ? t("chart.viewChart") : t("chart.viewTable")}
                    </button>
                  </div>
                  <div className="flex gap-2 items-center flex-wrap mb-2.5">
                    <GroupPicker />
                    <MetricPicker />
                  </div>
                  {report ? (
                    <>
                      <Legend report={report} />
                      {tableView ? (
                        <SeriesTable report={report} metric={metric} />
                      ) : (
                        <UsageChart report={report} metric={metric} />
                      )}
                    </>
                  ) : null}
                  <EmptyOrError report={report} />
                </div>

                {report ? (
                  <ActiveIdle report={report} />
                ) : (
                  <div className="q-sec" style={{ margin: 0 }}>
                    <div className="q-skel h-45" />
                  </div>
                )}
              </div>

              {report ? <Breakdown report={report} /> : null}
              <p className="q-faint" style={{ fontSize: 12, marginTop: 16 }}>
                <ClockIcon className="q-icon s14" aria-hidden /> {t("footnote")}
              </p>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

function startPage(): void {
  if (getUsageState().query.scope !== "global" && !selectedThread()) setScope("global");
  refreshUsage();
  if (getUsageState().query.view === "limits") loadAccountLimitsIfStale();
}

function emptyReport(): UsageReport {
  return {
    scope: "global",
    scope_id: null,
    range: { since: null, until: null },
    group_by: "harness",
    bucket: null,
    series_group_by: null,
    totals: {
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cached_creation_tokens: 0,
      cost_micros: 0,
      ttft_ms: 0,
      tps: 0,
      wall_ms: 0,
      generation_ms: 0,
      active_ms: 0,
      idle_ms: 0,
      runtime_ms: 0,
      turns: 0,
    },
    buckets: [],
    series: [],
    groups: [],
  };
}
