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
import { TimeRangePicker } from "@/components/range-picker";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import { DAY_MS } from "@/lib/job-times";
import { useProviderApps } from "@/lib/provider-apps";
import { providerInfo } from "@/lib/provider-catalog";
import { isOperator } from "@/lib/roles";
import { ProviderMinutes } from "@/features/providers/minutes";
import { SetupChip } from "@/features/provider/connection";
import { setupStatus, useProviderSetup } from "@/features/provider/setup";
import { type RangeSearch, rangeSearch, useSetSearch } from "@/lib/search-params";
import {
  type ChartPer,
  getProvidersOverview,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
  type ProvidersOverview,
} from "@/lib/providers";
import { rangePhrase, resolveRange, type TimeRange } from "@/lib/time-range";

/** The overview, with where its range started, so its bars never meet another range's start. */
type LoadedOverview = ProvidersOverview & { from: number };

async function load(range: TimeRange, per: ChartPer): Promise<LoadedOverview> {
  const { from } = resolveRange(range);
  const overview = await getProvidersOverview(range, { chart: per });
  return { ...overview, from };
}

const overviewQuery = (range: TimeRange, per: ChartPer) =>
  pageQuery(["providers", range, per], () => load(range, per));

const rangeParams = rangeSearch(PROVIDER_RANGES, PROVIDER_DEFAULT_RANGE);
const { rangeOf, toSearch } = rangeParams;

// A point a day, or an hour over a day or two, where a point a day would say little.
function perOf(range: TimeRange): ChartPer {
  const { from, to } = resolveRange(range);
  return to - from <= 2 * DAY_MS ? "hour" : "day";
}

export const Route = createFileRoute("/_authed/_workspace/providers/")({
  validateSearch: rangeParams.validateSearch,
  loader: ({ location }) => {
    const range = rangeOf(rangeParams.validateSearch(location.search));
    return loadPage(overviewQuery(range, perOf(range)));
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: ProvidersPage,
});

// Modal starts runners in the workspace's own account, so there's no runner price to list.
const MODAL_ROW = [{ id: "modal", why: "Runs in your own Modal account" }];

function ProvidersPage() {
  const range = rangeOf(Route.useSearch());
  const setSearch = useSetSearch<RangeSearch>();
  const { report: overview } = usePageReport(
    overviewQuery(range, perOf(range)),
    Route.useLoaderData(),
  );
  const { current, user } = Route.useRouteContext();
  const installed = useProviderApps(current.workspace.id);
  const { setup } = useProviderSetup(current.workspace.id);
  // Connected: the org installed the cloud's GitHub App, or a job ran on it in this range (GitHub
  // can't list a personal account's apps).
  const connected = useMemo(
    () =>
      new Set<string>([
        ...(installed ?? []),
        ...overview.providers.map((p) => p.provider),
        // Modal connects with a token, not a GitHub App.
        ...(setup?.modal?.connected ? ["modal"] : []),
      ]),
    [installed, overview, setup],
  );

  const modalOn = useFlag("provider-modal");
  const apiOn = useFlag("provider-api");
  // Members can't read the balance: then the Balance chips stay unset and the heading shows none.
  const { data: balance } = useQuery({ ...balanceQuery, enabled: apiOn });
  const funded = (balance?.balanceMicros ?? 0) > 0;
  const methods = apiOn
    ? (id: string): ProviderMethodsState => {
        const on = USAGE_METHODS.filter((m) => providerInfo(id).methods[m] === true);
        const set = on.filter((m) =>
          m === "balance"
            ? funded
            : m === "byok"
              ? id === "modal" && !!setup?.modal?.connected
              : connected.has(id),
        );
        return { on, set };
      }
    : undefined;
  const ranOn = useMemo(() => new Set(overview.providers.map((p) => p.provider)), [overview]);

  const picker = (
    <TimeRangePicker
      {...PROVIDER_RANGES}
      value={range}
      onChange={(next: TimeRange) => setSearch(toSearch(next))}
    />
  );

  return (
    <section>
      <PageHeader
        title="Providers"
        action={
          apiOn &&
          balance && (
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
          )
        }
      />
      <div className="grid gap-8">
        {overview.providers.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              No jobs in this workspace ran on a provider in {rangePhrase(range)}.
            </p>
            {picker}
          </div>
        ) : (
          <SectionBoundary>
            <ProviderMinutes overview={overview} from={overview.from} picker={picker} />
          </SectionBoundary>
        )}

        <SectionBoundary>
          <HostedRunnersTable
            connected={connected}
            extra={modalOn ? MODAL_ROW : undefined}
            methods={methods}
            operator={isOperator(user)}
            status={
              setup &&
              ((id) => <SetupChip provider={id} status={setupStatus(setup, id, ranOn.has(id))} />)
            }
          />
        </SectionBoundary>

        <p className="max-w-3xl text-xs text-muted-foreground">
          Prices are list prices, checked {overview.pricesChecked}. Plan is each runner cloud's
          cheapest plan for real CI. Your own machines are on{" "}
          <Link to="/runners" className="underline">
            Runners
          </Link>
          .
        </p>
      </div>
    </section>
  );
}
