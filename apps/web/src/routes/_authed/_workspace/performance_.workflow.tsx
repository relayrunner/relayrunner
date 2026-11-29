// One workflow over the range, from the runs it already had (routed runs, GitHub's own and provider
// evaluations), at two levels. A run can use several runners, so runs show how the workflow does
// with the mix it uses: their time with the job time each used by runner underneath, and the job
// that sets their length. A job runs on one runner, so runners are compared job by job. Opened from
// a row of Performance's Workflows tab (GET /api/job-times/workflow,
// apps/api/src/reports/workflow-compare.ts).
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeftIcon, FlaskConicalIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { Change, runnerTitle } from "@/components/performance-workflows";
import { ProviderMark, providerOf, RunnerMark } from "@/components/providers";
import { TimeRangePicker } from "@/components/range-picker";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { InfoTip } from "@/components/ui/info-tip";
import { type ChartRunner, WorkflowRunsChart } from "@/components/workflow-runs-chart";
import { lastJobs, median, typicalRun } from "@/lib/workflow-runs";
import { interpolate } from "@/lib/chart-trend";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import {
  clock,
  environmentColor,
  getWorkflowReport,
  JOB_RANGES,
  plural,
  runCost,
  type WorkflowReport,
  type WorkflowRunner,
} from "@/lib/job-times";
import { providerInfo } from "@/lib/provider-catalog";
import { rangeSearch, textParam, useSetSearch } from "@/lib/search-params";
import { rangePhrase, type TimeRange } from "@/lib/time-range";
import { cn } from "@/lib/utils";

const DEFAULT_RANGE: TimeRange = "7d";
const ranges = rangeSearch(JOB_RANGES, DEFAULT_RANGE);

/** Providers listed under "Not tried" before "Show more". */
const UNTRIED_SHOWN = 3;

// `repo` and `workflow` name it (no `workflow` for one GitHub didn't name). `metric=cost` charts
// cost per run instead of time, `metric=wait` the longest wait for a runner in each run.
type Search = {
  repo: number;
  workflow?: string;
  range?: TimeRange;
  metric?: "cost" | "wait";
};

const validateSearch = (search: Record<string, unknown>): Search => {
  const repo = Number(search.repo);
  return {
    repo: Number.isSafeInteger(repo) && repo > 0 ? repo : 0,
    workflow: textParam(search.workflow),
    ...ranges.validateSearch(search),
    metric: search.metric === "cost" || search.metric === "wait" ? search.metric : undefined,
  };
};

function load(search: Search, range: TimeRange): Promise<WorkflowReport | null> {
  const ref = { repositoryId: search.repo, workflow: search.workflow ?? null };
  if (!ref.repositoryId) return Promise.resolve(null);
  // Not found: no runs of it in the range.
  return getWorkflowReport(range, ref).catch((error: { status?: number }) => {
    if (error.status === 404) return null;
    throw error;
  });
}

const workflowQuery = (search: Search, range: TimeRange) =>
  pageQuery(["workflow-report", search.repo, search.workflow, range], () => load(search, range));

export const Route = createFileRoute("/_authed/_workspace/performance_/workflow")({
  validateSearch,
  loaderDeps: ({ search: { repo, workflow } }) => ({ repo, workflow }),
  loader: ({ location }) => {
    const search = validateSearch(location.search);
    return loadPage(workflowQuery(search, ranges.rangeOf(search)));
  },
  // A new range loads in the page, and the toggles change only the chart.
  shouldReload: ({ cause }) => cause !== "stay",
  component: WorkflowPage,
});

function WorkflowPage() {
  const search = Route.useSearch();
  const range = ranges.rangeOf(search);
  const setSearch = useSetSearch<Search>();
  const { report } = usePageReport(workflowQuery(search, range), Route.useLoaderData());
  const title = search.workflow ?? report?.workflow ?? "Unnamed workflow";

  return (
    <section>
      <Link
        to="/performance"
        search={{ range: search.range }}
        className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-3.5" />
        Performance
      </Link>
      <PageHeader title={title}>
        {report
          ? `${report.repository} · ${plural(report.jobs.length, "job")}. How its runs went, and how each runner it used does on each job.`
          : "How its runs went, and how each runner it used does on each job."}
      </PageHeader>
      <div className="grid gap-6">
        <div className="flex flex-wrap items-center gap-3">
          <TimeRangePicker
            {...JOB_RANGES}
            value={range}
            onChange={(next) => setSearch(ranges.toSearch(next))}
          />
        </div>
        {report === null ? (
          <p className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
            No runs of this workflow in {rangePhrase(range)}. Try a longer range.
          </p>
        ) : (
          <SectionBoundary>
            <Overview report={report} range={range} />
          </SectionBoundary>
        )}
      </div>
    </section>
  );
}

function Overview({ report, range }: { report: WorkflowReport; range: TimeRange }) {
  const search = Route.useSearch();
  const setSearch = useSetSearch<Search>();
  const metric = search.metric ?? "time";
  const runners: ChartRunner[] = useMemo(
    () =>
      report.runners.map((runner, index) => ({
        key: runner.key,
        name: runnerTitle(runner),
        color: environmentColor(index)!,
      })),
    [report],
  );
  const colors = new Map(runners.map((runner) => [runner.key, runner.color]));
  const lasts = useMemo(() => lastJobs(report), [report]);
  const slowest = lasts[0] ?? null;
  const medianRun = median(report.runs.map((run) => run.ms));
  const evaluations = report.runs.filter((run) => run.evaluation).length;

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Median run" value={medianRun === null ? "—" : clock(medianRun)}>
          First job queued to last job finished
        </Stat>
        <Stat label="Passing runs" value={String(report.runs.length)}>
          {evaluations > 0
            ? `${plural(evaluations, "evaluation run")} among them`
            : rangePhrase(range)}
        </Stat>
        <Stat label="Finishes last most often" value={slowest?.name ?? "—"} small>
          {slowest &&
            `In ${Math.round((slowest.runs / Math.max(report.runs.length, 1)) * 100)}% of runs`}
        </Stat>
      </div>

      <Card className="gap-0 p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">Runs over {rangePhrase(range)}</h2>
            <p className="text-sm text-muted-foreground">
              {metric === "cost"
                ? "Each dot is one passing run's cost at list prices, in the order they finished."
                : metric === "wait"
                  ? "Each dot is the longest any job of one passing run waited for a runner, in the order runs finished."
                  : "Each dot is one passing run, from its first job queued to its last job finished, in the order they finished."}{" "}
              The line follows the median of nearby runs. The bars underneath are the job time each
              run used, by runner.
            </p>
          </div>
          <div
            role="group"
            aria-label="Show"
            className="inline-flex rounded-md bg-raised-2 p-0.5 text-sm"
          >
            {(
              [
                ["Time", undefined],
                ["Waiting", "wait"],
                ["Cost per run", "cost"],
              ] as const
            ).map(([label, value]) => (
              <button
                key={label}
                type="button"
                aria-pressed={search.metric === value}
                onClick={() => setSearch({ metric: value })}
                className={cn(
                  "rounded-[5px] px-2.5 py-0.5 whitespace-nowrap",
                  search.metric === value
                    ? "bg-card font-medium shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <WorkflowRunsChart runs={report.runs} runners={runners} metric={metric} />
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {runners.map((runner) => (
            <span key={runner.key} className="flex items-center gap-1.5 whitespace-nowrap">
              <span
                aria-hidden
                className="inline-block size-2 rounded-[3px]"
                style={{ background: runner.color }}
              />
              {runner.name}
            </span>
          ))}
          {evaluations > 0 && (
            <span className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="inline-block size-2.5 rounded-full border-2 border-foreground" />
              Evaluation run
            </span>
          )}
        </div>
      </Card>

      {lasts.length > 0 && <TypicalRun report={report} lasts={lasts} />}

      <div className="grid gap-3">
        <div>
          <h2 className="font-semibold">Each job by runner</h2>
          <p className="text-sm text-muted-foreground">
            A job runs on one runner, so this is where runners compare, however a run's jobs were
            spread. The bar covers most of a runner's runs of the job and the tick marks the median.
            {report.baseline && " The dashed line is GitHub's median."}
          </p>
        </div>
        <JobTables report={report} colors={colors} />
      </div>

      <Untried report={report} />
    </>
  );
}

function Stat({
  label,
  value,
  small = false,
  children,
}: {
  label: string;
  value: string;
  small?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="grid content-start gap-0.5 rounded-xl border bg-card px-4 py-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={cn(
          "font-semibold tabular-nums",
          small ? "truncate text-base leading-7" : "text-xl",
        )}
        title={small ? value : undefined}
      >
        {value}
      </span>
      <span className="text-xs text-muted-foreground">{children}</span>
    </div>
  );
}

function TypicalRun({
  report,
  lasts,
}: {
  report: WorkflowReport;
  lasts: { name: string; runs: number }[];
}) {
  const jobs = useMemo(() => typicalRun(report), [report]);
  const slowest = lasts[0]!.name;
  const max = Math.max(...jobs.map((job) => job.endMs), 1) * 1.04;
  const at = (ms: number) => `${(ms / max) * 100}%`;
  return (
    <Card className="gap-3 p-4">
      <div>
        <h2 className="font-semibold">What sets the run time</h2>
        <p className="text-sm text-muted-foreground">
          A typical run, from each job's median start and finish across these runs. A run lasts
          until its last job finishes, so the job that ends last is the one to speed up.
        </p>
      </div>
      <div className="grid gap-2">
        {jobs.map((job) => (
          <div
            key={job.name}
            className="grid items-center gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(0,14rem)_1fr]"
          >
            <span className="truncate" title={job.name}>
              {job.name}
            </span>
            <span className="relative h-5 rounded-md bg-raised-2">
              <span
                className={cn(
                  "absolute inset-y-0.5 flex items-center rounded px-1.5 text-[11px] font-medium whitespace-nowrap tabular-nums",
                  job.name === slowest
                    ? "bg-foreground text-background"
                    : "bg-muted-foreground/40 text-foreground",
                )}
                style={{
                  left: at(job.startMs),
                  width: `max(2.25rem, calc(${at(job.endMs)} - ${at(job.startMs)}))`,
                }}
              >
                {clock(job.endMs - job.startMs)}
              </span>
            </span>
          </div>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">{slowest}</span> finishes last in{" "}
        {Math.round((lasts[0]!.runs / Math.max(report.runs.length, 1)) * 100)}% of runs.
      </p>
    </Card>
  );
}

function JobTables({ report, colors }: { report: WorkflowReport; colors: Map<string, string> }) {
  const spreads = useMemo(() => runnerSpreads(report), [report]);
  const evaluations = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of report.runs)
      if (run.evaluation)
        for (const job of run.jobs) {
          const id = `${job.name}\u001f${job.environment}`;
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    return counts;
  }, [report]);
  return (
    <div className="grid gap-3">
      {report.jobs.map((name) => (
        <JobTable
          key={name}
          name={name}
          report={report}
          colors={colors}
          spreads={spreads}
          evaluations={evaluations}
        />
      ))}
    </div>
  );
}

function JobTable({
  name,
  report,
  colors,
  spreads,
  evaluations,
}: {
  name: string;
  report: WorkflowReport;
  colors: Map<string, string>;
  spreads: Map<string, RunnerSpread>;
  evaluations: Map<string, number>;
}) {
  const rows = report.runners
    .flatMap((runner) => {
      const stat = runner.jobs[name];
      const range = spreads.get(runner.key)?.jobs.get(name);
      return stat?.medianMs != null && range ? [{ runner, stat, range }] : [];
    })
    .sort((a, b) => a.range.mid - b.range.mid);
  if (rows.length === 0) return null;
  const base = rows.find((row) => row.runner.key === report.baseline)?.range.mid ?? null;
  // One scale for this job's rows, so their ranges line up against each other.
  const max = Math.max(...rows.map((row) => row.range.hi), 1) * 1.05;
  const only = rows.length === 1 ? rows[0]!.runner : null;

  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pt-3 pb-2">
        <h3 className="font-semibold">{name}</h3>
        <span className="text-xs text-muted-foreground">
          {only ? `Only ran on ${runnerTitle(only)}` : `${plural(rows.length, "runner")}`}
        </span>
      </div>
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="border-y text-left text-xs whitespace-nowrap text-muted-foreground">
            <th className="px-4 py-2 font-medium">Runner</th>
            <th className="w-[40%] min-w-56 px-4 py-2 font-medium">
              <span className="inline-flex items-center gap-1.5">
                Running time
                <InfoTip label="Running time">
                  <p>
                    The number is the median. The bar shows where most runs of the job fall, and the
                    tick marks the median. Waiting for a runner isn't included.
                  </p>
                </InfoTip>
              </span>
            </th>
            {base !== null && <th className="px-4 py-2 text-right font-medium">vs GitHub</th>}
            <th className="px-4 py-2 text-right font-medium">Waiting</th>
            <th className="px-4 py-2 text-right font-medium">Cost</th>
            <th className="px-4 py-2 text-right font-medium">Runs</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ runner, stat, range }) => {
            const spec = runnerSpecText(runner);
            const evals = evaluations.get(`${name}\u001f${runner.key}`) ?? 0;
            const wait = spreads.get(runner.key)?.jobWaits.get(name) ?? null;
            const isBase = runner.key === report.baseline;
            return (
              <tr key={runner.key} className="border-b last:border-0">
                <td className="px-4 py-2.5">
                  <span className="flex items-center gap-2 whitespace-nowrap">
                    <RunnerMark runner={runner} className="size-5 rounded-[5px]" />
                    <span className="font-medium">{runnerTitle(runner)}</span>
                    {spec && <span className="text-xs text-muted-foreground">{spec}</span>}
                  </span>
                </td>
                <td className="px-4 py-2.5">
                  <span className="flex items-center gap-4">
                    <span className="w-12 shrink-0 font-medium whitespace-nowrap">
                      {clock(range.mid)}
                    </span>
                    <RangeBar
                      range={range}
                      max={max}
                      color={colors.get(runner.key)!}
                      marker={isBase ? null : base}
                      className="flex-1"
                    />
                  </span>
                </td>
                {base !== null && (
                  <td className="px-4 py-2.5 text-right">
                    {isBase ? (
                      <span className="text-xs text-muted-foreground">Baseline</span>
                    ) : (
                      <Change pct={Math.round(((range.mid - base) / base) * 100)} />
                    )}
                  </td>
                )}
                <td className="px-4 py-2.5 text-right whitespace-nowrap text-muted-foreground">
                  {clock(wait)}
                </td>
                <td className="px-4 py-2.5 text-right whitespace-nowrap">{runCost(stat.usd)}</td>
                <td className="px-4 py-2.5 text-right text-xs whitespace-nowrap text-muted-foreground">
                  {evals === stat.runs ? (
                    <span className="inline-flex items-center gap-1.5">
                      <FlaskConicalIcon aria-hidden className="size-3" />
                      {evals} eval
                    </span>
                  ) : (
                    stat.runs
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Untried({ report }: { report: WorkflowReport }) {
  const [all, setAll] = useState(false);
  // Live providers only, the ones people know first.
  const untried = report.untried
    .map((id) => providerInfo(id))
    .filter((provider) => provider.status === "live")
    .sort((a, b) => Number(b.featured) - Number(a.featured));
  if (untried.length === 0) return null;
  const shown = all ? untried : untried.slice(0, UNTRIED_SHOWN);
  return (
    <div className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pt-3 pb-2">
        <h2 className="font-semibold">Not tried on this workflow</h2>
        <span className="text-xs text-muted-foreground">
          An evaluation runs the workflow on one of these a few times
        </span>
      </div>
      <ul className="border-t">
        {shown.map((provider) => (
          <li
            key={provider.id}
            className="flex items-center justify-between gap-3 border-b px-4 py-2.5 last:border-0"
          >
            <span className="flex items-center gap-2 whitespace-nowrap">
              <ProviderMark provider={provider.id} className="size-5 rounded-[5px]" />
              <span className="font-medium">{provider.name}</span>
            </span>
            <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" asChild>
              <Link to="/providers/$provider/evaluate" params={{ provider: provider.id }}>
                <FlaskConicalIcon aria-hidden className="size-3.5" />
                Evaluate
              </Link>
            </Button>
          </li>
        ))}
      </ul>
      {untried.length > UNTRIED_SHOWN && (
        <div className="border-t px-2 py-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `Show ${untried.length - UNTRIED_SHOWN} more`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Most of a runner's runs of a job (10th to 90th percentile) and their median, in ms. */
type Range = { lo: number; mid: number; hi: number };
/** A runner's spread of each job, and the median wait of each job for it. */
type RunnerSpread = { jobs: Map<string, Range>; jobWaits: Map<string, number> };

function rangeOf(values: number[]): Range | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return {
    lo: interpolate(sorted, 0.1),
    mid: interpolate(sorted, 0.5),
    hi: interpolate(sorted, 0.9),
  };
}

/** Each runner's spread of each job's successful runs there, wherever the rest of the run went. */
function runnerSpreads(report: Pick<WorkflowReport, "runners" | "runs" | "jobs">) {
  const spreads = new Map<string, RunnerSpread>();
  for (const runner of report.runners) {
    const jobs = new Map<string, Range>();
    const jobWaits = new Map<string, number>();
    for (const name of report.jobs) {
      const ran = report.runs.flatMap((run) =>
        run.jobs.filter((job) => job.name === name && job.environment === runner.key),
      );
      const range = rangeOf(ran.map((job) => job.ms));
      if (range) jobs.set(name, range);
      const wait = rangeOf(ran.flatMap((job) => (job.waitMs === null ? [] : [job.waitMs])));
      if (wait) jobWaits.set(name, wait.mid);
    }
    spreads.set(runner.key, { jobs, jobWaits });
  }
  return spreads;
}

/**
 * A track on its table's shared scale: a soft bar over most runs, a tick at the median, and a
 * dashed `marker` (GitHub's median) to read it against.
 */
function RangeBar({
  range,
  max,
  color,
  marker = null,
  className,
}: {
  range: Range;
  max: number;
  color: string;
  marker?: number | null;
  className?: string;
}) {
  const at = (ms: number) => `${Math.min(ms / max, 1) * 100}%`;
  return (
    <span
      className={cn("relative flex h-4 items-center", className)}
      title={`Most runs ${clock(range.lo)}–${clock(range.hi)} · median ${clock(range.mid)}`}
    >
      <span className="h-2 w-full rounded-full bg-raised-2" />
      <span
        className="absolute h-2 rounded-full"
        style={{
          left: at(range.lo),
          width: `max(6px, calc(${at(range.hi)} - ${at(range.lo)}))`,
          background: color,
          opacity: 0.4,
        }}
      />
      {marker !== null && (
        <span
          aria-hidden
          className="absolute -inset-y-1 border-l border-dashed border-muted-foreground"
          style={{ left: at(marker) }}
        />
      )}
      <span
        className="absolute h-4 w-[3px] -translate-x-1/2 rounded-full"
        style={{ left: at(range.mid), background: color }}
      />
    </span>
  );
}

/** "4 vCPU": what tells two runners of one provider apart. A machine's name says enough. */
function runnerSpecText(runner: WorkflowRunner) {
  if (providerOf(runner) === "machine") return null;
  if (runner.size) return `${runner.size.vcpus} vCPU`;
  // A cloud runner named by its provider: its label says which one.
  return runnerTitle(runner) === runner.label ? null : runner.label;
}
