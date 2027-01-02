// Lines over days (or weeks), one per series. Where a series has no value, a faint dashed line
// bridges the gap, unless the chart leaves gaps blank. The provider pages draw each runner type's queue wait, job time or failure rate.
import { Fragment } from "react";
import { dayHeading, dayTick, labelledIndexes, TipHead, TipRow } from "@/components/chart-parts";
import { Swatch } from "@/components/stacked-bars";
import { TimePlot } from "@/components/time-plot";
import { linePaths } from "@/lib/chart-paths";

export type Line = {
  key: string;
  label: string;
  color: string;
  values: (number | null)[];
  /** Draw it dashed, for a line to compare the others with. */
  dashed?: boolean;
};

/**
 * Lines through `starts` (each point's bar start), from zero up to a round step past the highest
 * value. `step` picks the tick interval and `format` writes values for the tooltip.
 */
export function LineChart({
  starts,
  bucketMs,
  lines,
  step,
  axis,
  format,
  label,
  ceiling = Infinity,
  height = 220,
  bridge = true,
}: {
  starts: number[];
  bucketMs: number;
  lines: Line[];
  step: (max: number) => number;
  axis: (value: number) => string;
  format: (value: number) => string;
  label: string;
  /** The most the axis goes up to, such as 100 for a percentage. */
  ceiling?: number;
  height?: number;
  /** Join values across missing ones with a faint dashed line. */
  bridge?: boolean;
}) {
  let max = 0;
  for (const { values } of lines) for (const value of values) max = Math.max(max, value ?? 0);
  const tick = step(max || 1);
  const top = Math.min(Math.max(Math.ceil((max * 1.05) / tick), 1) * tick, Math.max(ceiling, tick));
  const ticks = Array.from({ length: Math.round(top / tick) + 1 }, (_, i) => i * tick);
  return (
    <TimePlot
      kind="line"
      height={height}
      label={label}
      length={starts.length}
      ticks={ticks}
      axis={axis}
      indexes={labelledIndexes(starts.length)}
      date={(i) => dayTick(starts[i]!)}
      dots={(i, { x, y }) =>
        lines.map((line) => {
          const value = line.values[i];
          return value == null ? null : (
            <circle key={line.key} cx={x(i)} cy={y(value)} r={3} fill={line.color} />
          );
        })
      }
      tip={(i) => (
        <>
          <TipHead title={dayHeading(starts[i]!, bucketMs)} />
          {lines.map((line) => {
            const value = line.values[i];
            return (
              <TipRow
                key={line.key}
                mark={<Swatch color={line.color} className="size-2" />}
                label={line.label}
                value={value == null ? "—" : format(value)}
              />
            );
          })}
        </>
      )}
    >
      {({ x, y }) =>
        lines.map(({ key, values, color, dashed }) => {
          const { line, gaps, dots } = linePaths(values, x, y);
          return (
            <Fragment key={key}>
              {bridge && gaps && (
                <path
                  d={gaps}
                  stroke={color}
                  strokeOpacity={0.5}
                  strokeWidth={1.5}
                  fill="none"
                  strokeDasharray="3 4"
                />
              )}
              <path
                d={line}
                stroke={color}
                strokeWidth={2}
                fill="none"
                strokeDasharray={dashed ? "4 4" : undefined}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {dots.map(({ cx, cy }) => (
                <circle key={cx} cx={cx} cy={cy} r={3} fill={color} />
              ))}
            </Fragment>
          );
        })
      }
    </TimePlot>
  );
}
