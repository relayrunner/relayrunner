// Lines over days (or weeks), one per series. Where a series has no value, a faint dashed line
// bridges the gap, unless the chart leaves gaps blank. The provider pages draw each runner type's queue wait, job time or failure rate.
import {
  CartesianGrid,
  type DotItemDotProps,
  Line as Curve,
  LineChart as Chart,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";
import {
  dayHeading,
  dayTick,
  INDEX_AXIS,
  LINE_CURSOR,
  labelledIndexes,
  TIP_CARD,
  TipHead,
  TipRow,
} from "@/components/chart-parts";
import { Swatch } from "@/components/stacked-bars";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";

export type Line = {
  key: string;
  label: string;
  color: string;
  values: (number | null)[];
  /** Draw it dashed, for a line to compare the others with. */
  dashed?: boolean;
};

/**
 * Lines through `starts` (each point's bar start), from zero (or a round step below the lowest
 * negative value) up to a round step past the highest
 * value. `ticks` picks the step for a highest value; `format` writes values for the axis and tooltip.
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
  const values = lines.flatMap((line) => line.values.map((v) => v ?? 0));
  const max = Math.max(...values, 0);
  // Values below zero, such as a change in percent, take the axis down past zero too.
  const min = Math.min(...values, 0);
  const tick = step(Math.max(max, -min) || 1);
  const top = Math.min(Math.max(Math.ceil((max * 1.05) / tick), 1) * tick, Math.max(ceiling, tick));
  const bottom = Math.floor((min * 1.05) / tick) * tick;
  const ticks = Array.from(
    { length: Math.round((top - bottom) / tick) + 1 },
    (_, i) => bottom + i * tick,
  );
  const data = starts.map((start, i) => ({ start, i }));
  type Row = (typeof data)[number];

  // A point on its own has no line to sit on, so it gets a dot.
  const lonely =
    (values: (number | null)[], color: string) =>
    ({ cx, cy, index }: DotItemDotProps) =>
      values[index] != null && values[index - 1] == null && values[index + 1] == null ? (
        <circle key={index} cx={cx} cy={cy} r={3} fill={color} />
      ) : (
        <g key={index} />
      );

  return (
    <ChartContainer config={{}} className="aspect-auto w-full" style={{ height }}>
      <Chart
        data={data}
        aria-label={label}
        margin={{ top: 10, right: 12, bottom: 0, left: 0 }}
        style={{ overflow: "visible" }}
      >
        <CartesianGrid vertical={false} stroke="var(--border)" />
        {bottom < 0 && <ReferenceLine y={0} stroke="var(--muted-foreground)" strokeOpacity={0.6} />}
        <XAxis
          {...INDEX_AXIS}
          ticks={labelledIndexes(starts.length)}
          tickFormatter={(i: number) => dayTick(starts[i]!)}
        />
        <YAxis
          domain={[bottom, top]}
          ticks={ticks}
          tickFormatter={axis}
          width={44}
          tickLine={false}
          axisLine={false}
          fontSize={10}
          allowDataOverflow
        />
        <ChartTooltip
          cursor={LINE_CURSOR}
          isAnimationActive={false}
          content={({ active, payload }) => {
            const row = payload?.[0]?.payload as Row | undefined;
            if (!active || !row) return null;
            return (
              <div className={TIP_CARD}>
                <TipHead title={dayHeading(row.start, bucketMs)} />
                {lines.map((line) => {
                  const value = line.values[row.i];
                  return (
                    <TipRow
                      key={line.key}
                      mark={<Swatch color={line.color} className="size-2" />}
                      label={line.label}
                      value={value == null ? "—" : format(value)}
                    />
                  );
                })}
              </div>
            );
          }}
        />
        {bridge &&
          lines
            .filter((line) => line.values.includes(null))
            .map((line) => (
              <Curve
                key={`${line.key}-bridge`}
                dataKey={(row: Row) => line.values[row.i]}
                connectNulls
                stroke={line.color}
                strokeOpacity={0.5}
                strokeWidth={1.5}
                strokeDasharray="3 4"
                dot={false}
                activeDot={false}
                tooltipType="none"
                isAnimationActive={false}
              />
            ))}
        {lines.map((line) => (
          <Curve
            key={line.key}
            dataKey={(row: Row) => line.values[row.i]}
            stroke={line.color}
            strokeWidth={2}
            strokeDasharray={line.dashed ? "4 4" : undefined}
            strokeLinejoin="round"
            strokeLinecap="round"
            dot={lonely(line.values, line.color)}
            activeDot={{ r: 3, fill: line.color, stroke: "none" }}
            isAnimationActive={false}
          />
        ))}
      </Chart>
    </ChartContainer>
  );
}
