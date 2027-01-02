import type { ProviderMinutes } from "@relayrunner/api-types";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import { useFlag } from "@/lib/use-flag";
import { PageHeader } from "@/components/page-header";
import { HostedRunnersTable, type ProviderMethodsState } from "@/components/hosted-runners-table";
import { useQuery } from "@tanstack/react-query";
import { WalletIcon } from "lucide-react";
import { USAGE_METHODS } from "@relayrunner/providers/catalog";
import { balanceQuery, balanceText } from "@/lib/usage-methods";
import { OptionPicker, TimeRangePicker } from "@/components/range-picker";
import { Legend, StackedBars, useSeriesPick } from "@/components/stacked-bars";
import { useHistoryDrill } from "@/lib/history-link";
import { pageQuery, queryClient, useLoadingReport } from "@/lib/query";
import { DAY_MS } from "@/lib/job-times";
import { providerColors } from "@/lib/provider-colors";
import { prefetchProviderList } from "@/features/provider/setup";
import { providerInfo } from "@/lib/provider-catalog";
import { canManage, isOperator } from "@/lib/roles";
import { minutes } from "@/lib/usage";
import { SetupChip } from "@/features/provider/setup-chip";
import { setupStatus, useProviderSetup } from "@/features/provider/setup";
import {
  optionParam,
  type RangeSearch,
  rangeSearch,
  unlessDefault,
  useSetSearch,
} from "@/lib/search-params";
import {
  type ChartPer,
  getProviderMinutes,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
} from "@/lib/providers";
import { rangeDays, rangePhrase, resolveRange, type TimeRange } from "@/lib/time-range";
import { startOfDay } from "@/lib/time-zone";
import { ChartCard } from "@/components/chart-card";

/** The overview, with where its range started, so its bars never meet another range's start. */
type LoadedOverview = ProviderMinutes & { from: number };

async function load(range: TimeRange, per: ChartPer): Promise<LoadedOverview> {
  const { from } = resolveRange(range);
  const overview = await getProviderMinutes(range, per);
  return { ...overview, from };
}

const overviewQuery = (range: TimeRange, per: ChartPer) =>
  pageQuery(["providers", range, per], () => load(range, per));

const rangeParams = rangeSearch(PROVIDER_RANGES, PROVIDER_DEFAULT_RANGE);
const { rangeOf, toSearch } = rangeParams;

const PER_OPTIONS = [
  { value: "day", label: "Daily" },
  { value: "week", label: "Weekly" },
] as const;

type ProvidersSearch = RangeSearch & { per?: ChartPer };

// Daily, with weekly to pick once a range holds two weeks to compare; hourly over a day or two,
// where a point a day would say little.
const offersWeeks = (range: TimeRange) => rangeDays(range) >= 14;
const hourly = (range: TimeRange) => {
  const { from, to } = resolveRange(range);
  return to - from <= 2 * DAY_MS;
};
function perOf(search: ProvidersSearch): ChartPer {
  const range = rangeOf(search);
  if (offersWeeks(range)) return search.per ?? "day";
  return hourly(range) ? "hour" : "day";
}

// The range, and `?per=week` for weekly points over a range that offers them.
const validateSearch = (search: Record<string, unknown>): ProvidersSearch => ({
  ...rangeParams.validateSearch(search),
  // The default first: optionParam drops it, so the URL only ever holds `?per=week`.
  per: optionParam(search.per, ["day", "week"] as const),
});

export const Route = createFileRoute("/_authed/_workspace/providers/")({
  validateSearch,
  beforeLoad: ({ context: { current, flags }, cause }) => {
    if (cause !== "enter") return;
    prefetchProviderList(
      current.workspace.id,
      flags["provider-api"],
      flags["provider-modal"],
      canManage(current.role),
    );
  },
  loader: ({ location }) => {
    const search = validateSearch(location.search);
    void queryClient.prefetchQuery(overviewQuery(rangeOf(search), perOf(search)));
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: ProvidersPage,
});

// Modal starts runners in the workspace's own account, so there's no runner price to list.
const MODAL_ROW = [{ id: "modal", why: "Runs in your own Modal account" }];

function ProvidersPage() {
  const search = Route.useSearch();
  const range = rangeOf(search);
  const per = perOf(search);
  const setSearch = useSetSearch<ProvidersSearch>();
  const overview = useLoadingReport(overviewQuery(range, per));
  const { current, user } = Route.useRouteContext();
  const modalOn = useFlag("provider-modal");
  const apiOn = useFlag("provider-api");
  const {
    apps: installed,
    setup,
    modal,
  } = useProviderSetup(current.workspace.id, {
    modal: modalOn,
    details: !apiOn,
  });
  // Connected: the org installed the cloud's GitHub App, or a job ran on it in this range (GitHub
  // can't list a personal account's apps).
  const connected = useMemo(
    () =>
      new Set<string>([
        ...(installed ?? []),
        ...(overview?.providers.map((p) => p.provider) ?? []),
        // Modal connects with a token, not a GitHub App.
        ...(modal?.connected ? ["modal"] : []),
      ]),
    [installed, overview, modal],
  );

  // Members can't read the balance: then the Balance chips stay unset and the heading shows none.
  const canReadBalance = apiOn && canManage(current.role);
  const { data: funds, isLoading: fundsLoading } = useQuery({
    ...balanceQuery,
    enabled: canReadBalance,
    refetchOnMount: false,
  });
  const balance = canReadBalance ? funds : undefined;
  const funded = (balance?.balanceMicros ?? 0) > 0;
  const methods = apiOn
    ? (id: string): ProviderMethodsState => {
        const on = USAGE_METHODS.filter((m) => providerInfo(id).methods[m] === true);
        const set = on.filter((m) =>
          m === "balance"
            ? funded
            : m === "byok"
              ? id === "modal" && !!modal?.connected
              : connected.has(id),
        );
        return { on, set };
      }
    : undefined;
  // Every read that says what's connected, so no provider moves between the two tables as they arrive.
  const connectionsKnown =
    !!overview && installed !== undefined && modal !== undefined && !fundsLoading;
  const ranOn = useMemo(() => new Set(overview?.providers.map((p) => p.provider)), [overview]);

  function chooseRange(next: TimeRange) {
    setSearch(toSearch(next));
  }

  return (
    <section>
      <PageHeader title="Providers">
        Where your jobs run, and what each place costs. Add a runner cloud by connecting its GitHub
        App, then use its label in <code>runs-on</code>.
      </PageHeader>
      <div className="grid gap-8">
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold">In use</h2>
            <TimeRangePicker {...PROVIDER_RANGES} value={range} onChange={chooseRange} />
          </div>
          {!overview ? (
            <div
              aria-busy
              aria-label="Loading billed minutes"
              className="h-72 animate-pulse rounded-xl border bg-card"
            />
          ) : overview.providers.length === 0 ? (
            <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-sm text-muted-foreground">
              No jobs in this workspace ran on a provider in {rangePhrase(range)}.
            </p>
          ) : (
            <>
              <SectionBoundary>
                <MinutesChart
                  overview={overview}
                  per={offersWeeks(range) ? per : null}
                  onPer={(next) => setSearch({ per: unlessDefault(next, "day") })}
                />
              </SectionBoundary>
            </>
          )}
        </div>

        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold">Runner clouds</h2>
            {apiOn && balance && (
              <span className="flex items-center gap-3 text-sm text-muted-foreground">
                <span className="inline-flex items-center gap-2">
                  <WalletIcon aria-hidden className="size-4" />
                  Balance
                  <span className="font-mono text-foreground tabular-nums">
                    {balanceText(balance.balanceMicros)}
                  </span>
                </span>
                <Link to="/billing" className="text-foreground underline-offset-4 hover:underline">
                  Add funds
                </Link>
              </span>
            )}
          </div>
          {connectionsKnown ? (
            <SectionBoundary>
              <HostedRunnersTable
                connected={connected}
                extra={modalOn ? MODAL_ROW : undefined}
                methods={methods}
                operator={isOperator(user)}
                status={
                  setup &&
                  ((id) => (
                    <SetupChip provider={id} status={setupStatus(setup, id, ranOn.has(id))} />
                  ))
                }
              />
            </SectionBoundary>
          ) : (
            <div
              aria-busy
              aria-label="Loading runner clouds"
              className="h-72 animate-pulse rounded-xl border bg-card"
            />
          )}
        </div>

        {overview && (
          <p className="max-w-3xl text-xs text-muted-foreground">
            Prices are list prices, checked {overview.pricesChecked}. Plan is each runner cloud's
            cheapest plan for real CI. Your own machines are on{" "}
            <Link to="/runners" className="underline">
              Runners
            </Link>
            .
          </p>
        )}
      </div>
    </section>
  );
}

/** What a bar of `bucketMs` covers, for the chart's title. */
const perText = (bucketMs: number) =>
  bucketMs > DAY_MS ? "per week" : bucketMs < DAY_MS ? "per hour" : "per day";

/**
 * Each provider's billed minutes an hour, a day or a week at a time, stacked biggest first, so the
 * areas show the volume and how it splits. `per` is null when the range is too short for weeks.
 */
function MinutesChart({
  overview,
  per,
  onPer,
}: {
  /** Its `from` is the range's start: a first bar that began before it is only counted from there. */
  overview: LoadedOverview;
  per: ChartPer | null;
  onPer: (per: ChartPer) => void;
}) {
  const series = useMemo(() => {
    const keys = overview.providers
      .filter((p) => p.billedMinutes > 0)
      .toSorted((a, b) => b.billedMinutes - a.billedMinutes)
      .map((p) => p.provider);
    const colors = providerColors(keys);
    return keys.map((key) => ({
      key,
      label: providerInfo(key).name,
      color: colors.get(key)!,
    }));
  }, [overview]);
  const { shown, legend } = useSeriesPick(series);
  const select = useHistoryDrill(overview.bucketMs);
  // One bar says nothing a table row doesn't.
  if (overview.buckets.length < 2 || series.length === 0) return null;
  const title = `Billed minutes ${perText(overview.bucketMs)}`;
  return (
    <ChartCard
      heading="h3"
      title={title}
      name="billed-minutes-by-provider"
      actions={
        per && <OptionPicker label="Bars" options={PER_OPTIONS} value={per} onChange={onPer} />
      }
    >
      <StackedBars
        buckets={overview.buckets.map((b) => ({
          start: Math.max(b.start, startOfDay(overview.from)),
          values: b.minutes,
        }))}
        bucketMs={overview.bucketMs}
        series={shown}
        format={(value) => `${minutes(value)} min`}
        label={`${title} by provider`}
        totalText={(total) => `${minutes(total)} min`}
        select={select}
        areas
      />
      <Legend series={series} {...legend} />
    </ChartCard>
  );
}
