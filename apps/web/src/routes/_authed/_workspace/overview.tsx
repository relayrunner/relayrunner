import { createFileRoute } from "@tanstack/react-router";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { TimeRangePicker } from "@/components/range-picker";
import { Providers, Signals, TopJobs } from "@/features/overview/breakdowns";
import { Headlines, Trends } from "@/features/overview/trends";
import { UnroutableWarning } from "@/features/overview/unroutable-warning";
import { OverviewWorkspacePicker } from "@/features/overview/workspace-picker";
import { requireFlagRoute } from "@/lib/flags";
import { getOverview } from "@/lib/overview";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import { isOperator } from "@/lib/roles";
import { type RangeSearch, rangeSearch, textParam, useSetSearch } from "@/lib/search-params";
import { type RangeOptions, rangePhrase, type TimeRange, trendPhrase } from "@/lib/time-range";
import { recentUnroutableQuery } from "@/lib/unroutable";

// As far back as the API's job rollup keeps hours (JOB_ROLLUP_HOURLY_DAYS).
const RANGES: RangeOptions = {
  presets: ["7d", "14d", "30d", "90d", "week", "lastweek", "month", "lastmonth"],
};
const ranges = rangeSearch(RANGES, "30d");
// `?workspace=` is another workspace an operator picked; anyone else always sees their own.
type OverviewSearch = RangeSearch & { workspace?: string };
const overviewQuery = (range: TimeRange, workspace: string | undefined) =>
  pageQuery(["overview", workspace ?? null, range], () => getOverview(range, workspace));

export const Route = createFileRoute("/_authed/_workspace/overview")({
  beforeLoad: requireFlagRoute("overview"),
  validateSearch: (search: Record<string, unknown>): OverviewSearch => ({
    ...ranges.validateSearch(search),
    workspace: textParam(search.workspace),
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ context, deps }) => {
    const workspace = pickedWorkspace(context.user, deps);
    const [report] = await Promise.all([
      loadPage(overviewQuery(ranges.rangeOf(deps), workspace)),
      // Read with the page so the warning doesn't push it down later. The page works without it.
      workspace
        ? null
        : loadPage(recentUnroutableQuery(context.current.workspace.id)).catch(() => null),
    ]);
    return report;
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
  const {
    report: { report, signals },
  } = usePageReport(overviewQuery(range, workspace), Route.useLoaderData());
  return (
    <section className="@container">
      <PageHeader
        title="Overview"
        className="mb-6"
        action={
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
            {report.prior && (
              <span className="text-sm text-muted-foreground max-[520px]:order-last max-[520px]:w-full max-[520px]:text-right">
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
      {!workspace && (
        <SectionBoundary>
          <UnroutableWarning workspaceId={current.workspace.id} />
        </SectionBoundary>
      )}
      {report.totals.jobs === 0 ? (
        <p className="rounded-xl border bg-card p-5 text-sm text-muted-foreground">
          No finished jobs in {rangePhrase(range)}. Jobs show up here once the GitHub App sees them
          run in a connected repo.
        </p>
      ) : (
        <div className="grid gap-4">
          <Headlines report={report} />
          <SectionBoundary>
            <Trends report={report} range={range} />
          </SectionBoundary>
          <div className="grid gap-4 @min-[920px]:grid-cols-[1.15fr_1fr]">
            <SectionBoundary>
              <Providers providers={report.providers} range={range} />
            </SectionBoundary>
            <SectionBoundary>
              <Signals signals={signals} range={range} />
            </SectionBoundary>
          </div>
          <SectionBoundary>
            <TopJobs
              jobs={report.jobs}
              cost={report.totals.cost + report.totals.includedCost}
              range={range}
            />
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
