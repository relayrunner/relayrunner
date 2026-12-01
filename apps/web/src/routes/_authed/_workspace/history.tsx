import { createFileRoute } from "@tanstack/react-router";
import { ChevronRightIcon, RouteIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Fragment, memo, useCallback, useMemo, useRef } from "react";
import { CommitBy } from "@/components/commit";
import { DurationChart, runPoints } from "@/components/duration-chart";
import { SectionBoundary } from "@/components/error-boundary";
import { JobList } from "@/components/job-list";
import { PageHeader } from "@/components/page-header";
import { PublicRepoMark } from "@/components/public-repo";
import { RepoSelect, repositoriesOf } from "@/components/repo-select";
import { AgentMark, RunFilterBar } from "@/components/run-filters";
import { HISTORY_TABS as TABS, PageTabs, viewOf } from "@/components/page-tabs";
import { TimeRangePicker } from "@/components/range-picker";
import { type Environments, RunLink, RunSheet, runJobsQuery } from "@/components/run-sheet";
import { RunnerMarks } from "@/components/runner-marks";
import { StatusIcon } from "@/components/status-icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { SECTION_HEADING } from "@/components/ui/data-table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { timeAgo } from "@/lib/activity";
import { authDisabled } from "@/lib/auth-client";
import { type Environment, plural } from "@/lib/job-times";
import { useLiveRefresh } from "@/lib/live-refresh";
import { loadPage, queryClient, usePageReport } from "@/lib/query";
import { dayHeading } from "@/lib/time-zone";
import { useNow } from "@/lib/use-now";
import {
  HISTORY_DEFAULT_RANGE,
  HISTORY_RANGES,
  type JobsReport,
  parseRunParam,
  type Run,
  type RunsReport,
  runParam,
  triggerText,
  jobsQuery,
  priorRunsQuery,
  resultOf,
  runsQuery,
} from "@/lib/runs";
import {
  optionParam,
  rangeSearch,
  textParam,
  unlessDefault,
  useSetSearch,
} from "@/lib/search-params";
import { parseRunFilters, type RunFilters } from "@relayrunner/api-types";
import { rangePhrase, type TimeRange, trendPhrase } from "@/lib/time-range";
import { cn, elapsed } from "@/lib/utils";

const ranges = rangeSearch(HISTORY_RANGES, HISTORY_DEFAULT_RANGE);
// While a run is going, how often the list is refetched. Paused while the tab is hidden or idle
// (lib/live-refresh.ts).
const LIST_REFRESH_MS = 15_000;
const HOVER_INTENT_MS = 120;

type View = (typeof TABS)[number]["value"];
const RESULTS = ["all", "success", "failed", "cancelled", "running"] as const;
const ROUTED = ["all", "routed"] as const;
const RUN_SORTS = ["newest", "longest", "slowest"] as const;

type Loaded = { view: "workflows"; runs: RunsReport } | { view: "jobs"; jobs: JobsReport };

// `run` and `job` name the run attempt and job open in the detail panel, in either view. The range
// and filters are in the URL too, each left out at its default; switching tabs clears them.
export type HistorySearch = RunFilters & {
  view?: View;
  run?: string;
  job?: number;
  range?: TimeRange;
  repo?: string;
  result?: ResultFilter;
  routed?: RoutedFilter;
  sort?: RunSort;
  /** The Jobs view's search. */
  q?: string;
  /** The workflow (or job) the chart shows, left out for the busiest. */
  chart?: string;
};

export const Route = createFileRoute("/_authed/_workspace/history")({
  validateSearch: (search: Record<string, unknown>): HistorySearch => {
    const run = parseRunParam(search.run) ? (search.run as string) : undefined;
    const job = Number(search.job);
    return {
      view: viewOf(TABS, search.view),
      run,
      job: run && Number.isSafeInteger(job) && job > 0 ? job : undefined,
      ...ranges.validateSearch(search),
      repo: textParam(search.repo),
      result: optionParam(search.result, RESULTS),
      routed: optionParam(search.routed, ROUTED),
      sort: optionParam(search.sort, RUN_SORTS),
      // Not trimmed, so a space typed between words stays.
      q: typeof search.q === "string" && search.q ? search.q : undefined,
      chart: textParam(search.chart),
      ...parseRunFilters(search),
    };
  },
  loaderDeps: ({ search }) => ({ view: search.view ?? "workflows" }),
  // Each view loads its first range here, and another range in the page.
  loader: async ({ deps: { view }, location }): Promise<Loaded> => {
    const search = location.search as HistorySearch;
    const range = ranges.rangeOf(search);
    const filters = parseRunFilters(search);
    if (view === "jobs") return { view, jobs: await loadPage(jobsQuery(range, filters)) };
    return { view, runs: await loadPage(runsQuery(range, filters)) };
  },
  // A tab shows as it was when it's come back to: the Workflows tab refreshes itself while runs
  // are going, and opening or closing the panel only changes the search.
  shouldReload: ({ cause }) => cause === "enter",
  component: HistoryPage,
});

/** The report's environments, by key. */
const byKey = (report: { environments: Environment[] }): Environments =>
  new Map(report.environments.map((env) => [env.key, env]));

/** The panel the URL opens, if any, with the run from the list when the list has it. */
function Panel({ runs, environments }: { runs?: Run[]; environments: Environments }) {
  const { run, job } = Route.useSearch();
  const ids = parseRunParam(run);
  if (!ids) return null;
  return (
    <RunSheet
      key={run}
      ids={ids}
      jobId={job}
      run={runs?.find((each) => runParam(each) === run)}
      environments={environments}
    />
  );
}

function HistoryPage() {
  const loaded = Route.useLoaderData();
  return (
    <section>
      <PageHeader title="History">
        Every workflow run and job in your connected repos, newest first. Open a run to see where
        each of its jobs ran and how long it waited for a runner.
      </PageHeader>
      <PageTabs tabs={TABS} value={loaded.view} />
      {loaded.view === "jobs" ? (
        <Jobs report={loaded.jobs} />
      ) : (
        <WorkflowRuns loaded={loaded.runs} />
      )}
    </section>
  );
}

function Jobs({ report }: { report: JobsReport }) {
  const environments = useMemo(() => byKey(report), [report]);
  return (
    <>
      <JobList report={report} />
      <Panel environments={environments} />
    </>
  );
}

type ResultFilter = (typeof RESULTS)[number];
type RoutedFilter = (typeof ROUTED)[number];
type RunSort = (typeof RUN_SORTS)[number];
// Runs still going, and ones without a usual time to compare with, go last.
const SORTS: Record<RunSort, ((run: Run) => number) | null> = {
  newest: null, // The report's own order.
  longest: (run) => run.wallMs ?? -1,
  slowest: (run) => (run.wallMs !== null && run.usualMs ? run.wallMs / run.usualMs : -1),
};
function WorkflowRuns({ loaded }: { loaded: RunsReport }) {
  const open = Route.useSearch({ select: (search) => search.run });
  const search = Route.useSearch();
  const range = ranges.rangeOf(search);
  const filters = useMemo(() => parseRunFilters(search), [search]);
  const { report, refetch } = usePageReport(runsQuery(range, filters), loaded);
  const repository = search.repo ?? "all";
  const result = search.result ?? "all";
  const routed = search.routed ?? "all";
  const sort = search.sort ?? "newest";
  const setSearch = useSetSearch<HistorySearch>();
  const setRange = (next: TimeRange) => setSearch(ranges.toSearch(next));
  const setRepository = (next: string) => setSearch({ repo: unlessDefault(next, "all") });
  const setResult = (next: ResultFilter) => setSearch({ result: unlessDefault(next, "all") });
  const setRouted = (next: RoutedFilter) => setSearch({ routed: unlessDefault(next, "all") });
  const setSort = (next: RunSort) => setSearch({ sort: unlessDefault(next, "newest") });

  const repositories = useMemo(() => repositoriesOf(report.runs), [report]);
  // The report holds the whole range, so the filters are applied here.
  const matches = useCallback(
    (run: Run) =>
      (repository === "all" || run.repository === repository) && (routed === "all" || run.routed),
    [repository, routed],
  );
  const runs = useMemo(() => {
    const shown = report.runs.filter(
      (run) =>
        matches(run) &&
        (result === "all" ||
          (result === "running"
            ? run.status !== "completed"
            : run.status === "completed" && resultOf(run.conclusion) === result)),
    );
    const by = SORTS[sort];
    return by ? shown.sort((a, b) => by(b) - by(a)) : shown;
  }, [report, matches, result, sort]);
  // The chart counts every result in its legend and shows the one picked.
  const chartPoints = useMemo(
    () => (result === "running" ? [] : runPoints(report.runs.filter(matches))),
    [report, matches, result],
  );
  // The prior stretch's runs, for the chart's change. A capped list isn't the whole stretch.
  const prior = useQuery({ ...priorRunsQuery(range, filters), enabled: !report.truncated }).data;
  const priorPoints = useMemo(
    () => prior?.runs && runPoints(prior.runs.filter(matches)),
    [prior, matches],
  );
  // Newest first, a heading starts each day: when each run last changed, as the list is ordered.
  const runDays = useMemo(
    () => (sort === "newest" ? runs.map((run) => dayHeading(run.updatedAt)) : null),
    [runs, sort],
  );
  // Refetched while a run on screen is going, so new jobs, runs and results show without a reload.
  // A failed refetch keeps the last answer up; the next tick retries.
  useLiveRefresh(() => refetch(), {
    intervalMs: LIST_REFRESH_MS,
    enabled: !authDisabled && runs.some((run) => run.status !== "completed"),
  });
  const environments = useMemo(() => byKey(report), [report]);

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <TimeRangePicker {...HISTORY_RANGES} value={range} onChange={setRange} />
        <RepoSelect value={repository} repositories={repositories} onChange={setRepository} />
        <RunFilterBar range={range} value={filters} onChange={setSearch} />
        <Select value={result} onValueChange={(value) => setResult(value as ResultFilter)}>
          <SelectTrigger size="sm" aria-label="Result">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any result</SelectItem>
            <SelectItem value="success">Succeeded</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
            <SelectItem value="running">In progress</SelectItem>
          </SelectContent>
        </Select>
        <Select value={routed} onValueChange={(value) => setRouted(value as RoutedFilter)}>
          <SelectTrigger size="sm" aria-label="Routing">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All runs</SelectItem>
            <SelectItem value="routed">Routed by RelayRunner</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(value) => setSort(value as RunSort)}>
          <SelectTrigger size="sm" aria-label="Sort runs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">Newest first</SelectItem>
            <SelectItem value="longest">Longest first</SelectItem>
            <SelectItem value="slowest">Slowest vs. usual</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {report.runs.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
          No runs in {rangePhrase(range)}. Runs show up here once the GitHub App sees them in a
          connected repo.
        </p>
      ) : (
        <>
          <SectionBoundary>
            <DurationChart
              points={chartPoints}
              range={range}
              noun="run"
              group={search.chart}
              onGroup={(chart) => setSearch({ chart })}
              groupLabel="Workflow"
              result={result === "all" || result === "running" ? undefined : result}
              onResult={(next) => setResult(next ?? "all")}
              prior={
                prior !== null && !prior?.truncated
                  ? { points: priorPoints, phrase: trendPhrase(range) }
                  : null
              }
              capped={report.truncated ? report.runs.length : undefined}
            />
          </SectionBoundary>
          <SectionBoundary>
            <TooltipProvider>
              <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                {runs.length === 0 && (
                  <li className="px-4 py-6 text-sm text-muted-foreground">
                    No runs match these filters.
                  </li>
                )}
                {runs.map((run, index) => {
                  const key = runParam(run);
                  const day = runDays?.[index];
                  return (
                    <Fragment key={key}>
                      {day && day !== runDays[index - 1] && (
                        <li className={SECTION_HEADING}>{day}</li>
                      )}
                      <RunRow
                        run={run}
                        environments={environments}
                        showRepository={repositories.length > 1}
                        open={open === key}
                      />
                    </Fragment>
                  );
                })}
              </ul>
            </TooltipProvider>
          </SectionBoundary>
          <Legend days={report.days} truncated={report.truncated} />
        </>
      )}
      <Panel runs={report.runs} environments={environments} />
    </div>
  );
}

// Memoized: opening one run re-renders that row, not every row.
const RunRow = memo(function RunRow({
  run,
  environments,
  showRepository,
  open,
}: {
  run: Run;
  environments: Environments;
  showRepository: boolean;
  open: boolean;
}) {
  const superseded = run.supersededBy ? "Superseded by a newer run" : undefined;
  const meta = [
    run.title ? run.workflow : null,
    showRepository && (
      <>
        {run.repository}
        <PublicRepoMark repository={run.repository} />
      </>
    ),
    triggerText(run),
    run.branch,
    run.runAttempt > 1 ? `attempt ${run.runAttempt}` : null,
    superseded?.toLowerCase(),
    run.startedAt ? timeAgo(run.startedAt) : null,
  ].filter(Boolean);
  // Opening a run usually follows a hover or focus by a moment, so its jobs start loading then and
  // the panel opens with them in place. A hover only counts once it rests, so sweeping the pointer
  // down the list doesn't fetch every run.
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
  const prefetch = () => void queryClient.prefetchQuery(runJobsQuery(run, run.status));

  return (
    <li>
      <RunLink
        run={run}
        aria-current={open ? "true" : undefined}
        onPointerEnter={() => (hover.current = setTimeout(prefetch, HOVER_INTENT_MS))}
        onPointerLeave={() => clearTimeout(hover.current)}
        onFocus={prefetch}
        className={cn(
          "grid w-full grid-cols-[auto_1fr_auto] items-center gap-x-3 px-4 py-3 text-left outline-none hover:bg-secondary/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[auto_1fr_auto_auto] sm:gap-x-5",
          open && "bg-secondary/40",
        )}
      >
        <StatusIcon status={run.status} conclusion={run.conclusion} label={superseded} />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium">
              {run.title ?? run.workflow ?? "Unnamed workflow"}
            </span>
            {run.routed && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="shrink-0 text-muted-foreground">
                    <RouteIcon role="img" aria-label="Routed by RelayRunner" className="size-3.5" />
                  </span>
                </TooltipTrigger>
                <TooltipContent className="grid max-w-64 gap-0.5 py-2">
                  <span className="font-medium">Routed by RelayRunner</span>
                  <span className="opacity-80">
                    Your Router picked the runner for this run's jobs.
                  </span>
                </TooltipContent>
              </Tooltip>
            )}
          </span>
          <span className="flex min-w-0 items-center gap-2.5 text-xs text-muted-foreground">
            <CommitBy actor={run.actor} sha={run.sha} className="shrink-0" />
            <AgentMark agent={run.agent} />
            <span className="truncate">
              {meta.map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && " · "}
                  {part}
                </Fragment>
              ))}
            </span>
          </span>
        </span>
        <RanOn keys={run.environments} environments={environments} />
        <span className="flex items-center gap-2">
          <WallTime run={run} />
          <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />
        </span>
      </RunLink>
    </li>
  );
});

/** Where a run's jobs ran, one mark per provider, each listing its runners on hover. */
function RanOn({ keys, environments }: { keys: string[]; environments: Environments }) {
  const runners = keys.map((key) => environments.get(key) ?? { key, label: key });
  return <RunnerMarks runners={runners} className="hidden sm:flex" />;
}

/**
 * The run's wall time, over a bar against the workflow's usual time: the tick is the usual time
 * and the bar fills to twice it, so a run slower than usual runs past the tick in amber.
 */
function WallTime({ run }: { run: Run }) {
  const running = run.status !== "completed";
  const now = useNow(running);
  const ms = running ? (run.startedAt ? now - run.startedAt : null) : run.wallMs;
  return (
    <span className="grid w-20 justify-items-end gap-1 tabular-nums">
      <span className={cn("text-sm font-semibold", running && "font-normal text-muted-foreground")}>
        {elapsed(ms)}
      </span>
      {run.usualMs !== null && ms !== null && (
        <span
          className="relative h-1 w-full overflow-hidden rounded-full bg-secondary"
          title={`Usual time ${elapsed(run.usualMs)}`}
        >
          <span
            className={cn(
              "absolute inset-y-0 left-0 rounded-full",
              ms > run.usualMs ? "bg-run" : "bg-muted-foreground/60",
            )}
            style={{ width: `${Math.min(ms / (2 * run.usualMs), 1) * 100}%` }}
          />
          <span className="absolute inset-y-0 left-1/2 w-px bg-foreground/50" />
        </span>
      )}
    </span>
  );
}

function Legend({ days, truncated }: { days: number; truncated: boolean }) {
  return (
    <div className="grid gap-2 text-xs text-muted-foreground">
      <p className="inline-flex items-center gap-1.5">
        <RouteIcon aria-hidden className="size-3.5" />
        Routed by RelayRunner
      </p>
      <p className="max-w-[62ch]">
        The bar under each time compares the run with its workflow's usual time, the p90 of its
        successful runs over {plural(days, "day")}. The tick is the usual time; a run past it shows
        in amber.
        {truncated && " Only the newest runs are shown."}
      </p>
    </div>
  );
}
