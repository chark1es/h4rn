import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UsageBucketPoint, UsageReport } from "@/gen";
import { harnessLabel } from "@/lib/entities";
import { formatCost, formatTokens } from "@/lib/format";
import { formatList } from "@/lib/i18n";

import { axisMoney, bucketLabel, bucketTotal, seriesColor } from "./presentation";
import type { ChartMetric } from "./usageStore";

/** Plot height in pixels, and the room the axes take around it. */
const HEIGHT = 190;
const LEFT = 48;
const TOP = 6;
const BOTTOM = 24;
/** Right padding so the last point's end dot is not clipped. */
const RIGHT = 6;

/** One series' value at a bucket: tokens (input + output) or dollars. */
export function seriesValue(point: UsageBucketPoint | undefined, metric: ChartMetric): number {
  if (!point) return 0;
  return metric === "cost" ? point.totals.cost_micros / 1_000_000 : bucketTotal(point, metric);
}

/** Rounds up to 1, 2, 2.5 or 5 times a power of ten, so the axis reads 0 / 50k / 100k. */
export function niceCeil(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

/** The pixel x of bucket `index` of `count` across a plot `width` wide. */
export function pointX(index: number, count: number, width: number): number {
  const plot = Math.max(width - LEFT - RIGHT, 1);
  return count <= 1 ? LEFT + plot / 2 : LEFT + (index / (count - 1)) * plot;
}

/** The bucket nearest pixel `x`. */
export function nearestIndex(x: number, count: number, width: number): number {
  if (count <= 1) return 0;
  const plot = Math.max(width - LEFT - RIGHT, 1);
  const ratio = (x - LEFT) / plot;
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

function useWidth() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * Usage over time as one line per harness or model, on one axis. A crosshair
 * snaps to the nearest bucket and its readout lists every series there;
 * arrow keys move it for keyboard readers. The table view stays the
 * accessible alternative to reading the lines.
 */
export function UsageLineChart({ report, metric }: { report: UsageReport; metric: ChartMetric }) {
  const { t } = useTranslation("usage");
  const [wrap, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);

  const count = report.buckets.length;
  if (count === 0) {
    return (
      <div className="q-empty" style={{ padding: "28px 0" }}>
        <p className="m-0">{t("chart.empty")}</p>
      </div>
    );
  }

  const name = (key: string) =>
    report.series_group_by === "harness" ? harnessLabel(key as never) : key;
  const format = (value: number) =>
    metric === "cost" ? formatCost(value * 1_000_000) : formatTokens(value);
  const values = report.series.map((series) =>
    report.buckets.map((_, index) => seriesValue(series.points[index], metric)),
  );
  const max = niceCeil(Math.max(1, ...values.flat()));
  const ticks = [max, max / 2, 0];
  const y = (value: number) => TOP + (1 - value / max) * HEIGHT;
  const x = (index: number) => pointX(index, count, width);
  const labels = report.buckets.map((point) => bucketLabel(point, report.bucket));
  const labelEvery = Math.max(1, Math.ceil(count / Math.max(2, Math.floor(width / 64))));

  const move = (clientX: number, element: HTMLElement) => {
    const left = element.getBoundingClientRect().left;
    setActive(nearestIndex(clientX - left, count, width));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = active ?? count - 1;
    if (event.key === "ArrowLeft") setActive(Math.max(0, current - 1));
    else if (event.key === "ArrowRight") setActive(Math.min(count - 1, current + 1));
    else if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(count - 1);
    else if (event.key === "Escape") setActive(null);
    else return;
    event.preventDefault();
  };

  const readout =
    active === null
      ? null
      : {
          left: x(active),
          label: labels[active] ?? "",
          rows: report.series
            .map((series, index) => ({
              key: series.key,
              color: seriesColor(series.key, index),
              name: name(series.key),
              value: values[index]?.[active] ?? 0,
            }))
            .sort((a, b) => b.value - a.value),
        };

  const shown = readout ?? {
    label: labels[count - 1] ?? "",
    rows: report.series.map((series, index) => ({
      name: name(series.key),
      value: values[index]?.[count - 1] ?? 0,
    })),
  };
  const valueText = t("chart.pointReadout", {
    label: shown.label,
    values: formatList(
      shown.rows.map((row) => t("chart.pointValue", { name: row.name, value: format(row.value) })),
      "unit",
      "short",
    ),
  });

  return (
    <div
      ref={wrap}
      className="q-chart-wrap q-line-chart"
      style={{ height: TOP + HEIGHT + BOTTOM }}
      // A crosshair over time is a slider over the buckets: the arrow keys
      // move it, and the value text reads the bucket and every series.
      role="slider"
      tabIndex={0}
      aria-label={t("chart.lineLabel")}
      aria-orientation="horizontal"
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={active ?? count - 1}
      aria-valuetext={valueText}
      onPointerMove={(event) => move(event.clientX, event.currentTarget)}
      onPointerLeave={() => setActive(null)}
      onFocus={() => setActive((current) => current ?? count - 1)}
      onBlur={() => setActive(null)}
      onKeyDown={onKey}
    >
      {width > 0 ? (
        <svg width={width} height={TOP + HEIGHT + BOTTOM} aria-hidden>
          {ticks.map((tick) => (
            <line
              key={tick}
              x1={LEFT}
              x2={width - RIGHT}
              y1={y(tick)}
              y2={y(tick)}
              stroke="var(--line)"
              strokeWidth={1}
              shapeRendering="crispEdges"
            />
          ))}
          {readout ? (
            <line
              x1={readout.left}
              x2={readout.left}
              y1={TOP}
              y2={TOP + HEIGHT}
              stroke="var(--fg-3)"
              strokeWidth={1}
              shapeRendering="crispEdges"
            />
          ) : null}
          {report.series.map((series, index) => {
            const points = values[index] ?? [];
            const color = seriesColor(series.key, index);
            const path = points
              .map(
                (value, at) => `${at === 0 ? "M" : "L"}${x(at).toFixed(1)},${y(value).toFixed(1)}`,
              )
              .join(" ");
            const last = points.length - 1;
            return (
              <g key={series.key}>
                {count > 1 ? (
                  <path
                    d={path}
                    fill="none"
                    stroke={color}
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                ) : null}
                {/* The end (or only) point, ringed in the surface color. */}
                <circle
                  cx={x(last)}
                  cy={y(points[last] ?? 0)}
                  r={4}
                  fill={color}
                  stroke="var(--bg)"
                  strokeWidth={2}
                />
                {readout && active !== null && active !== last ? (
                  <circle
                    cx={x(active)}
                    cy={y(points[active] ?? 0)}
                    r={4}
                    fill={color}
                    stroke="var(--bg)"
                    strokeWidth={2}
                  />
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}
      {ticks.map((tick) => (
        <span
          key={tick}
          className="num q-line-chart-tick"
          style={{ top: y(tick), width: LEFT - 6 }}
        >
          {metric === "cost" ? axisMoney(tick) : formatTokens(tick)}
        </span>
      ))}
      {width > 0
        ? report.buckets.map((point, index) =>
            (index % labelEvery === 0 && count - 1 - index >= labelEvery) || index === count - 1 ? (
              <span
                key={point.start}
                className="num q-line-chart-x"
                style={{ left: x(index), top: TOP + HEIGHT + 6 }}
              >
                {labels[index]}
              </span>
            ) : null,
          )
        : null}
      {readout ? (
        <div
          className="q-tip"
          style={{
            top: TOP,
            ...(readout.left > width / 2
              ? { right: width - readout.left + 12 }
              : { left: readout.left + 12 }),
          }}
        >
          <div className="q-faint num" style={{ marginBottom: 4 }}>
            {readout.label}
          </div>
          {readout.rows.map((row) => (
            <div className="r" key={row.key}>
              <span className="q-line-key-name">
                <i className="q-line-key" style={{ background: row.color }} />
                {row.name}
              </span>
              <b className="num">{format(row.value)}</b>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
