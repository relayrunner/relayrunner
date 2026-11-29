// Every successful run of one workflow over the window, for its page: a faint dot per run in the
// order they finished, so quiet days take no room, a line through the median of nearby runs, and
// evaluation runs as rings. A run can use more than one runner, so runs take no runner's color.
// Under them, like volume under a stock chart, a bar per run (or per few runs, where they crowd)
// of the job time it took, stacked by the runner each job ran on.
import { type PointerEvent, useMemo, useState } from "react";
import { ChartTip, OrderAxis, TipHead, TipRow, useWidth } from "@/components/chart-parts";
import { rollingSpreads } from "@/lib/chart-trend";
import { clock, niceStep, type WorkflowRunPoint } from "@/lib/job-times";
import { formatDateTime, shortDate } from "@/lib/time-zone";
import {
  type ChartMetric,
  groupRuns,
  jobTimeByRunner,
  median,
  runValue,
} from "@/lib/workflow-runs";

export type ChartRunner = { key: string; name: string; color: string };
export type { ChartMetric };

const TOP = 12;
const PLOT = 150;
const GAP = 10;
const VOLUME = 40;
const AXIS = 26;
const HEIGHT = TOP + PLOT + GAP + VOLUME + AXIS;
const RIGHT = 12;
/** The narrowest volume bar: runs crowded closer than this share one. */
const MIN_BAR = 3;

function costStep(max: number) {
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
  return steps.find((step) => step >= max / 4) ?? 10;
}

const costText = (usd: number) => (usd === 0 ? "$0" : `$${usd.toFixed(usd < 0.01 ? 3 : 2)}`);

export function WorkflowRunsChart({
  runs,
  runners,
  metric,
}: {
  /** Successful runs, oldest first. */
  runs: WorkflowRunPoint[];
  /** Every runner the runs used, for the volume bars' colors. */
  runners: ChartRunner[];
  metric: ChartMetric;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const cost = metric === "cost";
  const format = cost ? costText : clock;

  const { points, trend } = useMemo(() => {
    const points = runs.flatMap((run, index) => {
      const value = runValue(run, metric);
      return value === null ? [] : [{ run, index, value }];
    });
    const routed = points.filter((point) => !point.run.evaluation);
    const medians = rollingSpreads(routed.map((point) => point.value));
    return {
      points,
      trend: routed.map((point, at) => ({ index: point.index, value: medians[at]!.median })),
    };
  }, [runs, metric]);

  const left = cost ? 52 : 44;
  const plotWidth = Math.max(width - left - RIGHT, 1);
  const slot = plotWidth / Math.max(runs.length, 1);
  const size = Math.max(1, Math.ceil(MIN_BAR / slot));
  const groups = useMemo(
    () =>
      groupRuns(
        runs.map((run, index) => ({ run, index })),
        size,
      ).map((group) => ({
        first: group[0]!.index,
        runs: group.map((each) => each.run),
        byRunner: jobTimeByRunner(group.map((each) => each.run)),
      })),
    [runs, size],
  );

  const max =
    Math.max(
      ...points.map((point) => point.value),
      cost ? 0.01 : metric === "wait" ? 10_000 : 60_000,
    ) * 1.08;
  const step = cost ? costStep(max) : niceStep(max / 4);
  const yMax = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: Math.round(yMax / step) + 1 }, (_, i) => i * step);
  const x = (index: number) => left + (index + 0.5) * slot;
  const y = (value: number) => TOP + (1 - value / yMax) * PLOT;

  const volumeTop = TOP + PLOT + GAP;
  const volumeBottom = volumeTop + VOLUME;
  const volumeMax = Math.max(
    ...groups.map((group) => [...group.byRunner.values()].reduce((sum, ms) => sum + ms, 0)),
    1,
  );
  const barWidth = Math.max(1, slot * size - (slot * size > 4 ? 1 : 0));
  const order = runners.map((runner) => runner.key);

  const onMove = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const index = Math.floor((event.clientX - box.left - left) / slot);
    const group = Math.floor(Math.min(Math.max(index, 0), runs.length - 1) / size);
    setHover(groups[group] ? group : null);
  };
  const hovered = hover === null ? null : groups[hover];

  return (
    <div ref={ref} className="relative w-full">
      {width > 0 && (
        <svg
          className="block max-w-full"
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`${cost ? "Cost" : metric === "wait" ? "Wait" : "Time"} of each successful run in order, with the job time each run used by runner`}
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={left} x2={width - RIGHT} y1={y(tick)} y2={y(tick)} stroke="var(--border)" />
              <text
                x={left - 8}
                y={y(tick) + 3.5}
                textAnchor="end"
                className="fill-muted-foreground text-[11px] tabular-nums"
              >
                {format(tick)}
              </text>
            </g>
          ))}
          <line
            x1={left}
            x2={width - RIGHT}
            y1={volumeBottom}
            y2={volumeBottom}
            stroke="var(--border)"
          />
          <OrderAxis
            times={runs.map((run) => run.at)}
            left={left}
            slot={slot}
            maxX={width - RIGHT - 32}
            top={TOP}
            bottom={volumeBottom}
          />
          {groups.map((group, at) => {
            let top = volumeBottom;
            const bar = left + group.first * slot;
            return (
              <g key={group.first} opacity={hover === null || hover === at ? 1 : 0.55}>
                {order.map((key) => {
                  const ms = group.byRunner.get(key);
                  if (!ms) return null;
                  const height = (ms / volumeMax) * VOLUME;
                  top -= height;
                  return (
                    <rect
                      key={key}
                      x={bar}
                      y={top}
                      width={barWidth}
                      height={height}
                      fill={runners.find((runner) => runner.key === key)!.color}
                    />
                  );
                })}
              </g>
            );
          })}
          {points.map((point) =>
            point.run.evaluation ? null : (
              <circle
                key={`${point.run.runId}-${point.run.runAttempt}`}
                cx={x(point.index)}
                cy={y(point.value)}
                r={2.5}
                fill="var(--muted-foreground)"
                fillOpacity={0.4}
              />
            ),
          )}
          {trend.length > 1 && (
            <polyline
              points={trend.map((point) => `${x(point.index)},${y(point.value)}`).join(" ")}
              fill="none"
              stroke="var(--foreground)"
              strokeWidth={2}
              strokeLinejoin="round"
            />
          )}
          {points.map((point) =>
            point.run.evaluation ? (
              <circle
                key={`e${point.run.runId}-${point.run.runAttempt}`}
                cx={x(point.index)}
                cy={y(point.value)}
                r={4.5}
                fill="var(--card)"
                stroke="var(--foreground)"
                strokeWidth={1.5}
              />
            ) : null,
          )}
          {hovered && (
            <line
              x1={left + (hovered.first + hovered.runs.length / 2) * slot}
              x2={left + (hovered.first + hovered.runs.length / 2) * slot}
              y1={TOP}
              y2={volumeBottom}
              stroke="var(--foreground)"
              strokeDasharray="3 3"
              pointerEvents="none"
            />
          )}
          <rect
            x={left}
            y={TOP}
            width={plotWidth}
            height={volumeBottom - TOP}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
      )}
      {hovered && (
        <ChartTip x={left + (hovered.first + hovered.runs.length / 2) * slot} y={TOP} width={width}>
          <RunsTip
            runs={hovered.runs}
            byRunner={hovered.byRunner}
            runners={runners}
            metric={metric}
          />
        </ChartTip>
      )}
    </div>
  );
}

function RunsTip({
  runs,
  byRunner,
  runners,
  metric,
}: {
  runs: WorkflowRunPoint[];
  byRunner: Map<string, number>;
  runners: ChartRunner[];
  metric: ChartMetric;
}) {
  const one = runs.length === 1 ? runs[0]! : null;
  const values = runs.flatMap((run) => {
    const value = runValue(run, metric);
    return value === null ? [] : [value];
  });
  const format = metric === "cost" ? costText : clock;
  const label = metric === "cost" ? "Cost" : metric === "wait" ? "Longest wait" : "Run time";
  return (
    <>
      <TipHead
        title={
          one
            ? formatDateTime(one.at)
            : `${shortDate(runs[0]!.at)}${shortDate(runs.at(-1)!.at) === shortDate(runs[0]!.at) ? "" : ` – ${shortDate(runs.at(-1)!.at)}`}`
        }
        aside={one?.evaluation ? "Evaluation run" : one ? undefined : `${runs.length} runs`}
      />
      {values.length > 0 && (
        <TipRow
          label={one ? label : `Median ${label.toLowerCase()}`}
          value={format(one ? values[0]! : median(values)!)}
        />
      )}
      <p className="mt-1 text-muted-foreground">Job time by runner</p>
      {runners
        .filter((runner) => byRunner.has(runner.key))
        .map((runner) => (
          <TipRow
            key={runner.key}
            mark={
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-[3px]"
                style={{ background: runner.color }}
              />
            }
            label={runner.name}
            value={clock(byRunner.get(runner.key)!)}
          />
        ))}
    </>
  );
}
