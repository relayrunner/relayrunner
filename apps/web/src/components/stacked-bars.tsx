// A bar per hour, day or week stacked by series, or filled areas with `areas`. The Providers page
// stacks billed minutes by provider in areas. Overview stacks passed and failed jobs in bars.
import { Fragment, type ReactNode, useState } from "react";
import {
  countScale,
  DAY_LABEL,
  dayHeading,
  dayTick,
  TipHead,
  TipNote,
  TipRow,
  topRounded,
} from "@/components/chart-parts";
import { TimePlot } from "@/components/time-plot";
import { monotone } from "@/lib/chart-paths";
import { DAY_MS } from "@/lib/job-times";
import { shortDate, startOfDay, zoneFormat, zoneParts } from "@/lib/time-zone";
import { cn, count } from "@/lib/utils";

/** A series' fill for bars, and for its swatch when that differs (stripes, say). */
export type Series<K extends string = string> = {
  key: K;
  label: string;
  color: string;
  swatch?: string;
};
export type StackedBucket = { start: number; values: Record<string, number> };

const HOUR_LABEL: Intl.DateTimeFormatOptions = { hour: "numeric" };
// How many hours apart hourly bars' labels may be.
const HOUR_STEPS = [1, 2, 3, 6, 12, 24];

/** An hourly bar's axis label: its hour ("3 PM"), or its date at midnight. */
const hourTick = (start: number) =>
  startOfDay(start) === start ? shortDate(start) : zoneFormat(HOUR_LABEL).format(start);

/**
 * A palette for series with no colour of their own, such as providers (several share their
 * brand's grey), in order of size. Past its end everything is grey.
 */
export const SERIES_COLORS = [
  "var(--job-test)",
  "var(--job-build)",
  "var(--job-lint)",
  "var(--job-e2e)",
  "var(--job-deploy)",
  "var(--job-other)",
];
export const seriesColor = (index: number) => SERIES_COLORS[index] ?? "var(--job-none)";

export function Swatch({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2.5 shrink-0 rounded-[3px]", className)}
      style={{ background: color }}
    />
  );
}

/**
 * A chart's legend. With `onPick`, each entry is a button that shows only its series, and the
 * others fade until it's picked again.
 */
const ITEM = "inline-flex items-center gap-1.5";

export function Legend({
  series,
  only,
  onPick,
}: {
  series: Series[];
  only?: string | null;
  onPick?: (key: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {series.map((s) => {
        const mark = (
          <>
            <Swatch color={s.swatch ?? s.color} />
            {s.label}
          </>
        );
        const picked = only === s.key;
        return onPick ? (
          <button
            key={s.key}
            type="button"
            aria-pressed={picked}
            title={picked ? "Show every series" : `Show only ${s.label}`}
            onClick={() => onPick(s.key)}
            className={cn(
              ITEM,
              "rounded-sm transition-opacity hover:text-foreground",
              only && !picked && "opacity-40",
            )}
          >
            {mark}
          </button>
        ) : (
          <span key={s.key} className={ITEM}>
            {mark}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Which series a chart shows when its legend can pick one: all of them, or only the picked one.
 * Spread `legend` into the Legend and draw `shown`.
 */
export function useSeriesPick<S extends { key: string }>(series: S[]) {
  const [only, setOnly] = useState<string | null>(null);
  const picked = only !== null && series.some((s) => s.key === only) ? only : null;
  return {
    shown: picked === null ? series : series.filter((s) => s.key === picked),
    legend: {
      only: picked,
      onPick: (key: string) => setOnly((current) => (current === key ? null : key)),
    },
  };
}

/**
 * Bars stacked bottom up in `series` order, or filled areas with `areas`. `format` writes a value
 * for the tooltip.
 */
export function StackedBars({
  buckets,
  bucketMs,
  series,
  format,
  label,
  height = 200,
  totalText,
  segmentGap = 2,
  defs,
  select,
  areas = false,
}: {
  buckets: StackedBucket[];
  bucketMs: number;
  series: Series[];
  format: (value: number) => string;
  label: string;
  height?: number;
  /** The bar's total for the top of its hover card, such as "1.2K min". */
  totalText?: (total: number) => string;
  /** Smaller gaps keep thin layers visible in compact charts. */
  segmentGap?: number;
  /** SVG patterns the series' colours refer to. */
  defs?: ReactNode;
  /** Where a click on a bar goes, with a line for its hover card, or null when it goes nowhere. */
  select?: (bucket: StackedBucket) => { hint: string; go: () => void } | null;
  /** Draw filled areas, one on top of the other, instead of bars. */
  areas?: boolean;
}) {
  const totals = buckets.map((bucket) =>
    series.reduce((n, s) => n + (bucket.values[s.key] ?? 0), 0),
  );
  const hourly = bucketMs < DAY_MS;
  // About 14 labels, fewer when the axis drops ones that would touch: hourly bars' every 1, 2, 3, 6
  // or 12 hours from midnight, so they land on round hours; day and week bars' counted back from the last.
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 14));
  const labelHours = HOUR_STEPS.find((hours) => hours >= labelEvery) ?? 24;
  const labelled = (bucket: StackedBucket, i: number) =>
    hourly
      ? zoneParts(bucket.start).hour % labelHours === 0
      : (buckets.length - 1 - i) % labelEvery === 0;
  const tick = (bucket: StackedBucket) => (hourly ? hourTick(bucket.start) : dayTick(bucket.start));
  const heading = (bucket: StackedBucket) =>
    hourly
      ? `${zoneFormat(DAY_LABEL).format(bucket.start)}, ${zoneFormat(HOUR_LABEL).format(bucket.start)} – ${zoneFormat(HOUR_LABEL).format(bucket.start + bucketMs)}`
      : dayHeading(bucket.start, bucketMs);
  return (
    <TimePlot
      kind={areas ? "area" : "bar"}
      height={height}
      label={label}
      length={buckets.length}
      indexes={buckets.flatMap((b, i) => (labelled(b, i) ? [i] : []))}
      date={(i) => tick(buckets[i]!)}
      ticks={countScale(Math.max(...totals, 1), 0, 1).ticks}
      axis={count}
      select={select && ((i) => select(buckets[i]!)?.go())}
      tip={(i) => {
        const bucket = buckets[i]!;
        const drill = select?.(bucket);
        return (
          <>
            <TipHead title={heading(bucket)} aside={totalText?.(totals[i]!)} />
            {series.toReversed().map((s) => {
              const value = bucket.values[s.key] ?? 0;
              if (!value) return null;
              return (
                <TipRow
                  key={s.key}
                  mark={<Swatch color={s.swatch ?? s.color} className="size-2" />}
                  label={s.label}
                  value={format(value)}
                />
              );
            })}
            {drill && <TipNote>{drill.hint}</TipNote>}
          </>
        );
      }}
    >
      {({ x, y, step }) => {
        // Accumulate each series on the one below it, visiting each sample just once.
        const sums = buckets.map(() => 0);
        const width = Math.min(step / 2, 72);
        const end = buckets.length - 1;
        let floor = `${x(end)},${y(0)}H${x(0)}`;
        return (
          <>
            {defs && <defs>{defs}</defs>}
            {series.map(({ key, color }) => {
              let bars = "";
              for (const [i, bucket] of buckets.entries()) {
                const value = bucket.values[key] ?? 0;
                if (!value) continue;
                const prev = sums[i]!;
                sums[i] = prev + value;
                if (areas) continue;
                const bottom = y(prev) - (prev ? segmentGap : 0);
                const height = Math.max(bottom - y(sums[i]!), 1);
                bars += topRounded(
                  x(i) - width / 2,
                  bottom,
                  width,
                  height,
                  sums[i] === totals[i] ? 2 : 0,
                );
              }
              if (!areas) return <path key={key} d={bars} fill={color} />;
              // Follow this series forward and the previous one back to fill just their difference.
              const heights = sums.map(y);
              const line = "M" + monotone(x, heights);
              const fill = line + "L" + floor + "Z";
              floor = monotone((i) => x(end - i), heights.reverse());
              return (
                <Fragment key={key}>
                  <path d={fill} fill={color} fillOpacity={0.35} />
                  <path d={line} fill="none" stroke={color} strokeWidth={1.5} />
                </Fragment>
              );
            })}
          </>
        );
      }}
    </TimePlot>
  );
}
