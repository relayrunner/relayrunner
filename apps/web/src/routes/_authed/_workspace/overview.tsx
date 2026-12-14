import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { useMemo } from "react";
import type { Signal } from "@relayrunner/api-types";
import { ChartCard } from "@/components/chart-card";
import { SectionBoundary } from "@/components/error-boundary";
import { LineChart } from "@/components/line-chart";
import { PageHeader } from "@/components/page-header";
import { OptionPicker } from "@/components/range-picker";
import { ShareBar } from "@/components/share-bar";
import { Legend, StackedBars, Swatch } from "@/components/stacked-bars";
import { requireFlagRoute } from "@/lib/flags";
import { DAY_MS, niceStep, spanText } from "@/lib/job-times";
import {
  DEFAULT_DAYS,
  getOverview,
  OVERVIEW_DAYS,
  type OverviewDays,
  type OverviewReport,
  runnerMixName,
} from "@/lib/overview";
import { providerColors } from "@/lib/provider-colors";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import { useSetSearch } from "@/lib/search-params";
import { AREAS, SIGNAL_COPY } from "@/lib/signals";
import { cn } from "@/lib/utils";

type Search = { days?: OverviewDays };

const validateSearch = (search: Record<string, unknown>): Search => {
  const days = Number(search.days);
  return OVERVIEW_DAYS.some((o) => o.value === days) && days !== DEFAULT_DAYS
    ? { days: days as OverviewDays }
    : {};
};

const overviewQuery = (days: OverviewDays) =>
  pageQuery(["overview", days], () => getOverview(days));

export const Route = createFileRoute("/_authed/_workspace/overview")({
  validateSearch,
  beforeLoad: requireFlagRoute("overview"),
  loader: ({ location }) =>
    loadPage(overviewQuery(validateSearch(location.search).days ?? DEFAULT_DAYS)),
  shouldReload: ({ cause }) => cause !== "stay",
  component: OverviewPage,
});

/** "$1,642" and "$53" in whole dollars, "$5.60" below $10. */
function dollars(usd: number) {
  return usd >= 10 ? `$${Math.round(usd).toLocaleString()}` : `$${usd.toFixed(2)}`;
}

function OverviewPage() {
  const search = Route.useSearch();
  const days = search.days ?? DEFAULT_DAYS;
  const setSearch = useSetSearch<Search>();
  const { report } = usePageReport(overviewQuery(days), Route.useLoaderData());
  const empty = report.byDay.every((d) => d.jobs === 0) && report.runners.length === 0;

  return (
    <section>
      <PageHeader
        className="max-w-6xl"
        title="Overview"
        action={
          <OptionPicker
            label="Range"
            options={OVERVIEW_DAYS}
            value={days}
            onChange={(next) => setSearch({ days: next === DEFAULT_DAYS ? undefined : next })}
          />
        }
      />
      {empty ? (
        <p className="max-w-6xl rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
          No finished jobs in this range yet.
        </p>
      ) : (
        <div className="grid max-w-6xl gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <SectionBoundary>
            <JobTimeCard report={report} />
          </SectionBoundary>
          <SectionBoundary>
            <SpendCard report={report} />
          </SectionBoundary>
          <SectionBoundary>
            <SignalsCard report={report} />
          </SectionBoundary>
          <div className="grid content-start gap-4">
            <SectionBoundary>
              <RunnerMixCard report={report} />
            </SectionBoundary>
            <SectionBoundary>
              <BreakdownCard report={report} />
            </SectionBoundary>
          </div>
        </div>
      )}
    </section>
  );
}

const P50 = "var(--rr-go)";
const P95 = "color-mix(in oklab, var(--rr-go) 45%, transparent)";

function JobTimeCard({ report }: { report: OverviewReport }) {
  const { p50Ms, p95Ms } = report.jobTime;
  return (
    <ChartCard
      title="Job time"
      name="overview-job-time"
      actions={
        <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
          <span className="inline-flex items-center gap-1.5">
            <Swatch color={P50} className="size-2" />
            p50 {p50Ms === null ? "—" : spanText(p50Ms)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Swatch color={P95} className="size-2" />
            p95 {p95Ms === null ? "—" : spanText(p95Ms)}
          </span>
        </div>
      }
    >
      <LineChart
        starts={report.byDay.map((d) => d.day)}
        bucketMs={DAY_MS}
        lines={[
          { key: "p95", label: "p95", color: P95, values: report.byDay.map((d) => d.p95Ms) },
          { key: "p50", label: "p50", color: P50, values: report.byDay.map((d) => d.p50Ms) },
        ]}
        step={(max) => niceStep(max / 4)}
        axis={(ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`)}
        format={spanText}
        label="Job time p50 and p95 per day"
        height={200}
        bridge={false}
      />
    </ChartCard>
  );
}

const BILLED = "var(--rr-go)";
const COVERED = "color-mix(in oklab, var(--rr-go) 35%, transparent)";

function SpendCard({ report }: { report: OverviewReport }) {
  const { total, covered, previous } = report.spend;
  const change = previous === null ? null : total - previous;
  return (
    <ChartCard
      title="Spend"
      name="overview-spend"
      note={covered > 0 ? `${dollars(covered)} covered by included minutes` : undefined}
      actions={
        <div className="flex items-center gap-2">
          <span className="text-xl font-semibold tabular-nums">{dollars(total)}</span>
          {change !== null && Math.abs(change) >= 0.01 && (
            <span
              className={cn(
                "rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums",
                change > 0
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                  : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
              )}
            >
              {change > 0 ? "+" : "−"}
              {dollars(Math.abs(change))}
            </span>
          )}
        </div>
      }
    >
      <StackedBars
        buckets={report.byDay.map((d) => ({
          start: d.day,
          values: { spend: d.spend, covered: d.covered },
        }))}
        bucketMs={DAY_MS}
        series={[
          { key: "spend", label: "Spend", color: BILLED },
          { key: "covered", label: "Included", color: COVERED },
        ]}
        format={(usd) => `$${usd.toFixed(2)}`}
        totalText={(usd) => `$${usd.toFixed(2)} at list price`}
        label="Spend per day"
        height={200}
      />
    </ChartCard>
  );
}

const AREA_TONE = {
  speed: "text-amber-600 dark:text-amber-400",
  cost: "text-emerald-600 dark:text-emerald-400",
  complexity: "text-indigo-600 dark:text-indigo-400",
} as const;

/** The number a signal leads with: an average wait, money, or how many. */
function signalFigure(signal: Signal) {
  if (signal.id === "queue-waits" && signal.count)
    return spanText((signal.minutes * 60_000) / signal.count).replace(/ 0s$/, "") + " avg";
  if (SIGNAL_COPY[signal.id].spend !== false && signal.cost >= 1) return dollars(signal.cost);
  return signal.count.toLocaleString();
}

function signalDetail(signal: Signal) {
  const row = signal.rows[0];
  if (!row) return null;
  const labels = row.labels?.join(", ");
  return labels && labels !== row.subject ? `${row.subject} · ${labels}` : row.subject;
}

function SignalsCard({ report }: { report: OverviewReport }) {
  return (
    <ChartCard
      title="Signals"
      name="overview-signals"
      actions={
        <Link
          to="/signals"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {report.signalCount ? `${report.signalCount} to look at` : "All signals"}
          <ArrowRightIcon aria-hidden className="size-3" />
        </Link>
      }
    >
      {report.signals.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing stands out in this range.</p>
      ) : (
        <ul className="divide-y">
          {report.signals.map((signal) => (
            <li key={signal.id}>
              <Link
                to="/signals"
                className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] sm:grid-cols-[6rem_minmax(0,1fr)_auto] items-center gap-3 py-3 hover:bg-muted/40"
              >
                <span
                  className={cn(
                    "text-[11px] font-semibold tracking-wide uppercase",
                    AREA_TONE[signal.area],
                  )}
                >
                  {AREAS[signal.area].title}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">
                    {SIGNAL_COPY[signal.id].title}
                  </span>
                  <span className="block truncate font-mono text-xs text-muted-foreground">
                    {signalDetail(signal)}
                  </span>
                </span>
                <span className="text-lg font-semibold tabular-nums">{signalFigure(signal)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </ChartCard>
  );
}

function RunnerMixCard({ report }: { report: OverviewReport }) {
  const colors = useMemo(() => providerColors(report.runners.map((r) => r.runner)), [report]);
  const series = report.runners.map((runner) => ({
    key: runner.runner,
    label: `${runnerMixName(runner.runner)} ${Math.round(runner.share * 100)}%`,
    color: colors.get(runner.runner)!,
  }));
  return (
    <ChartCard title="Runner mix" name="overview-runner-mix">
      <ShareBar
        label="Job minutes by runner"
        parts={report.runners.map((runner) => ({
          key: runner.runner,
          value: runner.minutes || runner.share,
          fill: colors.get(runner.runner)!,
          tip: (
            <div className="grid gap-0.5 text-xs">
              <span className="font-medium">{runnerMixName(runner.runner)}</span>
              <span className="tabular-nums">
                {runner.jobs.toLocaleString()} jobs · {runner.minutes.toLocaleString()} min
              </span>
              {runner.included && (
                <span className="text-muted-foreground tabular-nums">
                  {Math.round(
                    (runner.included.usedUsd / Math.max(runner.included.allowanceUsd, 0.01)) *
                      runner.included.minutes,
                  ).toLocaleString()}{" "}
                  of {runner.included.minutes.toLocaleString()} included min used this month
                </span>
              )}
            </div>
          ),
        }))}
      />
      <Legend series={series} />
    </ChartCard>
  );
}

function BreakdownCard({ report }: { report: OverviewReport }) {
  const byCost = report.repositories.some((r) => r.cost > 0);
  const value = (r: { cost: number; minutes: number }) => (byCost ? r.cost : r.minutes);
  const max = Math.max(...report.repositories.map(value), 1);
  return (
    <ChartCard
      title="Breakdown"
      name="overview-breakdown"
      actions={
        <Link
          to="/usage"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {byCost ? "Spend by repository" : "Minutes by repository"}
          <ArrowRightIcon aria-hidden className="size-3" />
        </Link>
      }
    >
      <ul className="grid gap-2.5">
        {report.repositories.map((repo) => (
          <li
            key={repo.repository}
            className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_4.5rem] items-center gap-3 text-sm"
          >
            <span className="truncate">{repo.repository}</span>
            <span className="h-1.5 rounded-full bg-muted">
              <span
                className="block h-full rounded-full bg-[var(--rr-go)]"
                style={{ width: `${(value(repo) / max) * 100}%` }}
              />
            </span>
            <span className="text-right tabular-nums">
              {byCost ? dollars(repo.cost) : `${repo.minutes.toLocaleString()} min`}
            </span>
          </li>
        ))}
        {report.otherRepositories && (
          <li className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_4.5rem] gap-3 text-sm text-muted-foreground">
            <span>Other repos</span>
            <span />
            <span className="text-right tabular-nums">
              {byCost
                ? dollars(report.otherRepositories.cost)
                : `${report.otherRepositories.minutes.toLocaleString()} min`}
            </span>
          </li>
        )}
      </ul>
    </ChartCard>
  );
}
