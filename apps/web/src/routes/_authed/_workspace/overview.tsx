import { createFileRoute } from "@tanstack/react-router";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { TimeRangePicker } from "@/components/range-picker";
import { Providers, Signals, TopJobs } from "@/features/overview/breakdowns";
import { Headlines, Trends } from "@/features/overview/trends";
import { requireFlagRoute } from "@/lib/flags";
import { getOverview } from "@/lib/overview";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import { type RangeSearch, rangeSearch, useSetSearch } from "@/lib/search-params";
import { type RangeOptions, rangePhrase, type TimeRange, trendPhrase } from "@/lib/time-range";

// As far back as the API's job rollup keeps hours (JOB_ROLLUP_HOURLY_DAYS).
const RANGES: RangeOptions = {
  presets: ["7d", "14d", "30d", "90d", "week", "lastweek", "month", "lastmonth"],
};
const ranges = rangeSearch(RANGES, "30d");
const overviewQuery = (range: TimeRange) =>
  pageQuery(["overview", range], () => getOverview(range));

export const Route = createFileRoute("/_authed/_workspace/overview")({
  beforeLoad: requireFlagRoute("overview"),
  validateSearch: ranges.validateSearch,
  loader: ({ location }) =>
    loadPage(overviewQuery(ranges.rangeOf(ranges.validateSearch(location.search)))),
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: OverviewPage,
});

function OverviewPage() {
  const range = ranges.rangeOf(Route.useSearch());
  const setSearch = useSetSearch<RangeSearch>();
  const {
    report: { report, signals },
  } = usePageReport(overviewQuery(range), Route.useLoaderData());
  return (
    <section className="@container max-w-6xl">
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
            <TimeRangePicker
              {...RANGES}
              value={range}
              onChange={(next) => setSearch(ranges.toSearch(next))}
            />
          </div>
        }
      />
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
            <TopJobs jobs={report.jobs} cost={report.totals.cost} range={range} />
          </SectionBoundary>
        </div>
      )}
    </section>
  );
}
