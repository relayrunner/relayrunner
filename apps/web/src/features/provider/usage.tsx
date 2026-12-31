// A provider page's usage: five numbers for the range, each the button that draws its own chart.
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Count } from "@/components/count";
import { type Line, LineChart } from "@/components/line-chart";
import { runnerName } from "@/components/providers";
import { StackedBars } from "@/components/stacked-bars";
import { clock, medianText, plural } from "@/lib/job-times";
import { getProviderTrends, type UsageMetric } from "@/lib/provider-trends";
import { costText, getProvidersOverview, type ProviderReport } from "@/lib/providers";
import type { TimeRange } from "@/lib/time-range";
import { minutes } from "@/lib/usage";
import { cn } from "@/lib/utils";

const HEIGHT = 220;

// Round steps for an axis of times: seconds, then minutes (never hours).
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].map(
  (s) => s * 1000,
);
const timeStep = (max: number) => TIME_STEPS.find((s) => s * 4 >= max) ?? Math.ceil(max / 4);
const timeAxis = (ms: number) => (ms < 60_000 ? `${ms / 1000}s` : `${Math.round(ms / 60_000)}m`);
// Fewer jobs than this in a day give no failure rate, so one failure in two jobs isn't 50%.
const RATE_JOBS = 10;
const shareStep = (max: number) => [1, 2, 5, 10, 20, 25, 50].find((s) => s * 4 >= max) ?? 25;

/** What each chart draws, where the number that picked it doesn't say. */
const TITLES: Record<UsageMetric, string> = {
  minutes: "Billed minutes a day",
  jobs: "Jobs a day",
  run: "Median job time on your busiest machine",
  wait: "Median queue wait on your busiest machine",
  failures: "Runner failures on your busiest machine",
};

function costNote({ provider, unpricedJobs }: ProviderReport) {
  if (provider === "github") return "GitHub's standard runners are free in public repos.";
  if (unpricedJobs > 0)
    return `${plural(unpricedJobs, "job")} ran on runner types without a known price and are left out of the cost.`;
  return null;
}

export function Usage({
  report,
  range,
  metric,
  onMetric,
}: {
  report: ProviderReport;
  range: TimeRange;
  metric: UsageMetric;
  onMetric: (metric: UsageMetric) => void;
}) {
  const { jobs, runnerFailures, stat } = report;
  const note = metric === "minutes" ? costNote(report) : null;
  const items: { metric: UsageMetric; label: string; value: ReactNode; unit: string }[] = [
    {
      metric: "minutes",
      label: "Est. cost",
      value: costText(report),
      unit: `${minutes(report.billedMinutes)} min`,
    },
    {
      metric: "jobs",
      label: "Jobs",
      value: <Count value={jobs} />,
      unit: `${Math.round(jobs / Math.max(report.days, 1)).toLocaleString("en-US")} a day`,
    },
    { metric: "run", label: "Job time", value: medianText(stat), unit: "Median" },
    { metric: "wait", label: "Queue wait", value: clock(stat.waitMs), unit: "Median" },
    {
      metric: "failures",
      label: "Runner failures",
      value: `${(jobs ? (runnerFailures / jobs) * 100 : 0).toFixed(1)}%`,
      unit: `${runnerFailures.toLocaleString("en-US")} of ${jobs.toLocaleString("en-US")}`,
    },
  ];
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="grid grid-cols-2 border-b @min-[40rem]/provider:grid-cols-5">
        {items.map((item) => {
          const on = item.metric === metric;
          return (
            <button
              key={item.metric}
              type="button"
              aria-pressed={on}
              onClick={() => onMetric(item.metric)}
              className={cn(
                "grid content-start gap-0.5 border-b-2 px-4 py-3 text-left transition-colors last:max-[40rem]:col-span-2",
                on ? "border-foreground" : "border-transparent hover:bg-raised-2/50",
              )}
            >
              <span className="text-xs text-muted-foreground">{item.label}</span>
              <span className={cn("text-xl font-semibold tabular-nums", !on && "text-ink-2")}>
                {item.value}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">{item.unit}</span>
            </button>
          );
        })}
      </div>
      <div className="grid gap-2 p-4">
        <h3 className="text-xs text-muted-foreground">{TITLES[metric]}</h3>
        {metric === "minutes" ? (
          <MinutesChart provider={report.provider} range={range} />
        ) : (
          <TrendChart provider={report.provider} range={range} metric={metric} />
        )}
        {note && <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
    </div>
  );
}

/** Holds the chart's place while it loads, or says why there isn't one. */
function Blank({ children }: { children?: ReactNode }) {
  return (
    <div
      className="grid place-items-center text-sm text-muted-foreground"
      style={{ height: HEIGHT }}
    >
      {children}
    </div>
  );
}

function MinutesChart({ provider, range }: { provider: string; range: TimeRange }) {
  const { data, error } = useQuery({
    queryKey: ["provider-minutes", range],
    queryFn: () => getProvidersOverview(range, { chart: "day" }),
  });
  if (!data?.buckets) return <Blank>{error && "Couldn't load this chart."}</Blank>;
  return (
    <StackedBars
      buckets={data.buckets.map(({ start, minutes: by }) => ({
        start,
        values: { all: by[provider] ?? 0 },
      }))}
      bucketMs={data.bucketMs}
      series={[{ key: "all", label: "Billed minutes", color: "var(--job-test)" }]}
      format={minutes}
      label={TITLES.minutes}
      height={HEIGHT}
    />
  );
}

/** Jobs as bars, or a time or failure rate as the busiest machine's line over the others, faint. */
function TrendChart({
  provider,
  range,
  metric,
}: {
  provider: string;
  range: TimeRange;
  metric: Exclude<UsageMetric, "minutes">;
}) {
  const { data, error } = useQuery({
    queryKey: ["provider-trends", provider, range],
    queryFn: () => getProviderTrends(provider, range),
  });
  if (!data) return <Blank>{error && "Couldn't load this chart."}</Blank>;
  const { runners, bucketMs } = data;
  const [lead] = runners;
  if (!lead) return <Blank>Not enough jobs to chart.</Blank>;
  if (metric === "jobs")
    return (
      <StackedBars
        buckets={lead.points.map(({ start }, i) => ({
          start,
          values: { all: runners.reduce((n, r) => n + (r.points[i]?.jobs ?? 0), 0) },
        }))}
        bucketMs={bucketMs}
        series={[{ key: "all", label: "Jobs", color: "var(--job-test)" }]}
        format={(n) => n.toLocaleString("en-US")}
        label={TITLES.jobs}
        height={HEIGHT}
      />
    );
  const failures = metric === "failures";
  // The busiest is drawn last, over the others.
  const lines = [...runners.slice(1), lead].map((runner): Line => ({
    key: runner.key,
    label: runnerName(provider, runner.label),
    color:
      runner === lead ? "var(--job-test)" : "color-mix(in oklab, var(--rr-idle) 45%, transparent)",
    values: runner.points.map((point) =>
      failures
        ? point.jobs >= RATE_JOBS
          ? (point.runnerFailures / point.jobs) * 100
          : null
        : (point[metric]?.p50 ?? null),
    ),
  }));
  const drawn = lines.filter((line) => line.values.some((value) => value !== null));
  if (!drawn.length) return <Blank>Not enough jobs to chart.</Blank>;
  return (
    <LineChart
      starts={lead.points.map((point) => point.start)}
      bucketMs={bucketMs}
      lines={drawn}
      step={failures ? shareStep : timeStep}
      ceiling={failures ? 100 : undefined}
      axis={failures ? (v) => `${v}%` : timeAxis}
      format={failures ? (v) => `${v.toFixed(1)}%` : clock}
      label={TITLES[metric]}
      height={HEIGHT}
      // A day with too few jobs for a rate stays blank rather than guessing one.
      bridge={!failures}
    />
  );
}
