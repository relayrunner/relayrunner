import { createFileRoute } from "@tanstack/react-router";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { TimeRangePicker } from "@/components/range-picker";
import { BreakdownPending, Providers, Signals, TopJobs } from "@/features/overview/breakdowns";
import { RunningNow } from "@/features/overview/running-now";
import { Headlines, HeadlinesPending, Trends, TrendsPending } from "@/features/overview/trends";
import { UnroutableWarning } from "@/features/overview/unroutable-warning";
import { OverviewWorkspacePicker } from "@/features/overview/workspace-picker";
import { requireFlagRoute } from "@/lib/flags";
import { machinesQuery } from "@/lib/machines";
import { getOverview, getOverviewSignals } from "@/lib/overview";
import { runningNowQuery, unroutableQuery } from "@/lib/overview-panels";
import { pageQuery, queryClient, useLoadingReport } from "@/lib/query";
import { isOperator } from "@/lib/roles";
import { type RangeSearch, rangeSearch, textParam, useSetSearch } from "@/lib/search-params";
import { type RangeOptions, rangePhrase, type TimeRange, trendPhrase } from "@/lib/time-range";

// As far back as the API's job rollup keeps hours (JOB_ROLLUP_HOURLY_DAYS).
const RANGES: RangeOptions = {
  presets: ["7d", "14d", "30d", "90d", "week", "lastweek", "month", "lastmonth"],
};
const ranges = rangeSearch(RANGES, "30d");
// `?workspace=` is another workspace an operator picked; anyone else always sees their own.
type OverviewSearch = RangeSearch & { workspace?: string };
const overviewQuery = (range: TimeRange, workspace: string | undefined) =>
  pageQuery(["overview", workspace ?? null, range], () => getOverview(range, workspace));
const signalsQuery = (range: TimeRange, workspace: string | undefined) =>
  pageQuery(["overview-signals", workspace ?? null, range], () =>
    getOverviewSignals(range, workspace),
  );

export const Route = createFileRoute("/_authed/_workspace/overview")({
  beforeLoad: ({ context, search, cause }) => {
    requireFlagRoute("overview")({ context });
    // These panels belong to the active workspace only. A range change or a hover
    // shouldn't ask GitHub for machine status.
    if (cause !== "enter" || pickedWorkspace(context.user, search)) return;
    void queryClient.prefetchQuery(runningNowQuery);
    void queryClient.prefetchQuery(machinesQuery);
    void queryClient.prefetchQuery(unroutableQuery(context.current.workspace.id));
  },
  validateSearch: (search: Record<string, unknown>): OverviewSearch => ({
    ...ranges.validateSearch(search),
    workspace: textParam(search.workspace),
  }),
  loaderDeps: ({ search }) => search,
  // Starts both reads without waiting: the page shows at once and fills in as each comes back.
  loader: ({ context, deps }) => {
    const range = ranges.rangeOf(deps);
    const workspace = pickedWorkspace(context.user, deps);
    void queryClient.prefetchQuery(overviewQuery(range, workspace));
    void queryClient.prefetchQuery(signalsQuery(range, workspace));
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: OverviewPage,
});

/** The workspace an operator picked, or undefined for the signed-in one. */
function pickedWorkspace(user: { role?: string | null }, search: OverviewSearch) {
  return isOperator(user) ? search.workspace : undefined;
}

function OverviewPage() {
  const search = Route.useSearch();
  const { user, current } = Route.useRouteContext();
  const operator = isOperator(user);
  const range = ranges.rangeOf(search);
  const workspace = pickedWorkspace(user, search);
  const setSearch = useSetSearch<OverviewSearch>();
  const report = useLoadingReport(overviewQuery(range, workspace));
  const signals = useLoadingReport(signalsQuery(range, workspace));
  return (
    <section className="@container">
      <PageHeader
        title="Overview"
        className="mb-6"
        action={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 @min-[40rem]:justify-end">
            {(!report || report.prior) && (
              <span className="text-sm text-muted-foreground @max-[40rem]:order-last @max-[40rem]:w-full">
                Changes compare with {trendPhrase(range)}
              </span>
            )}
            {operator && (
              <OverviewWorkspacePicker
                own={current.workspace}
                value={workspace}
                onChange={(id) => setSearch({ workspace: id })}
              />
            )}
            <TimeRangePicker
              {...RANGES}
              value={range}
              onChange={(next) => setSearch(ranges.toSearch(next))}
            />
          </div>
        }
      />
      {workspace && (
        <p className="mb-4 text-sm text-muted-foreground">
          This is another workspace's Overview. Links to other pages open your own workspace.
        </p>
      )}
      {/* Keep the query mounted so returning to "Yours" re-enables it and refreshes the warning. */}
      <UnroutableWarning workspaceId={current.workspace.id} enabled={!workspace} />
      {!workspace && (
        <SectionBoundary>
          <RunningNow />
        </SectionBoundary>
      )}
      {report?.totals.jobs === 0 ? (
        <p className="rounded-xl border bg-card p-5 text-sm text-muted-foreground">
          No finished jobs in {rangePhrase(range)}. Jobs show up here once the GitHub App sees them
          run in a connected repo.
        </p>
      ) : (
        <div className="grid gap-4">
          {report ? <Headlines report={report} /> : <HeadlinesPending />}
          <SectionBoundary>
            {report ? <Trends report={report} range={range} /> : <TrendsPending range={range} />}
          </SectionBoundary>
          <div className="grid gap-4 @min-[920px]:grid-cols-[1.15fr_1fr]">
            <SectionBoundary>
              {report ? (
                <Providers providers={report.providers} range={range} />
              ) : (
                <BreakdownPending title="Routing mix" />
              )}
            </SectionBoundary>
            <SectionBoundary>
              {signals === undefined ? (
                <BreakdownPending title="Signals" />
              ) : (
                <Signals signals={signals} range={range} />
              )}
            </SectionBoundary>
          </div>
          <SectionBoundary>
            {report ? (
              <TopJobs
                jobs={report.jobs}
                cost={report.totals.cost + report.totals.includedCost}
                range={range}
              />
            ) : (
              <BreakdownPending title="Top jobs by spend" />
            )}
          </SectionBoundary>
          <p className="text-xs text-muted-foreground">
            * Spend is an estimate. It prices each job at its provider's list price and takes off
            the minutes or credit that provider's plan includes each month, so your bills may
            differ.
          </p>
        </div>
      )}
    </section>
  );
}
