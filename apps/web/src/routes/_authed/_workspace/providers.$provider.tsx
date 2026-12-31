import {
  BILLING_PROVIDER_IDS,
  dayMs,
  priceAt,
  providerPlans,
  type RatePrices,
  isApiProvider,
  isSandboxProvider,
} from "@relayrunner/providers";
import { Count } from "@/components/count";
import { createFileRoute, Link } from "@tanstack/react-router";
import { TrustLabel } from "@/components/provider-trust";
import { ArrowLeftIcon, ArrowUpRightIcon } from "lucide-react";
import { useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { MachinePrices } from "@/components/machine-prices";
import { ProviderPlans } from "@/components/provider-plans";
import { ProviderTrendsCard } from "@/components/provider-trends";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import {
  type Percentile,
  PERCENTILE_OPTIONS,
  TREND_METRICS,
  type TrendMetric,
} from "@/lib/provider-trends";
import { providerStyle, runnerName, runnerSpec, TILE } from "@/components/providers";
import { TimeRangePicker } from "@/components/range-picker";
import { RunnerLink } from "@/components/runner-link";
import { StatTile } from "@/components/stat-tile";
import { SectionBoundary } from "@/components/error-boundary";
import { PageNotFound } from "@/components/page-message";
import { Button } from "@/components/ui/button";
import { createCellContext, DataTable, dataTableColumns, NUM } from "@/components/ui/data-table";
import { type ExportColumn, seconds } from "@/lib/table-export";
import { WorkflowLink } from "@/components/workflow-link";
import { clock, medianText, p90Text, plural } from "@/lib/job-times";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import {
  costText,
  getProviderReport,
  PRICE_VIEWS,
  type PriceView,
  type ProviderCounts,
  quickShare,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
  type ProviderReport,
  type ProviderRunner,
  rateName,
  rateText,
  reportCatalog,
} from "@/lib/providers";
import { evaluationSizes } from "@/lib/evaluations";
import { cn } from "@/lib/utils";
import { minutes } from "@/lib/usage";
import {
  optionParam,
  textParam,
  type RangeSearch,
  unlessDefault,
  rangeSearch,
  useSetSearch,
} from "@/lib/search-params";
import { rangePhrase, type TimeRange } from "@/lib/time-range";
import { usePageTitle } from "@/lib/page-title";
import { PageTabs, type Tab, viewOf } from "@/components/page-tabs";
import { canManage } from "@/lib/roles";
import { useFlag } from "@/lib/use-flag";
import {
  ConnectionTab,
  OtherAccountNotice,
  ReconnectBanner,
  SetupChip,
} from "@/features/provider/connection-tab";
import { EvaluationsTab } from "@/features/provider/evaluations-tab";
import { setupStatus, useProviderSetup } from "@/features/provider/setup";
import { UsageMethods } from "@/features/provider/usage-methods";
import { DirectionA } from "@/features/provider-proto/a";
import { DirectionB } from "@/features/provider-proto/b";
import { DirectionC } from "@/features/provider-proto/c";
import { EvaluateButton, type ProtoProps } from "@/features/provider-proto/shared";

const rangeParams = rangeSearch(PROVIDER_RANGES, PROVIDER_DEFAULT_RANGE);
const { rangeOf, toSearch } = rangeParams;

// The prototype's directions (?v=), and today's page to compare with.
const DIRECTIONS = [
  { value: "a", label: "A", body: DirectionA },
  { value: "b", label: "B", body: DirectionB },
  { value: "c", label: "C", body: DirectionC },
  { value: "today", label: "Today", body: null },
] as const;
type Direction = (typeof DIRECTIONS)[number]["value"];

type ProviderSearch = RangeSearch & {
  v?: Direction;
  view?: ProviderView;
  prices?: PriceView;
  chart?: TrendMetric;
  p?: Percentile;
  /** The user an agent's connect link was made for (the agents MCP server's connect_provider). */
  for?: string;
  /** What "Connect with <provider>" came back with, as `?boat=connected`, for the Connection tab. */
  [outcome: string]: unknown;
};

// The page's tabs. Evaluations shows only for providers that can run one.
const TABS = [
  { value: "overview", label: "Overview" },
  { value: "evaluations", label: "Evaluations" },
  { value: "pricing", label: "Pricing" },
  { value: "connection", label: "Connection" },
] as const satisfies Tab<string>[];
type ProviderView = (typeof TABS)[number]["value"];

// The tab (`?view=`, Overview without), the range, `?prices=chart` when Machine prices shows its
// chart, and the trend chart's metric and percentile when they aren't queue wait at P50.
const validateSearch = (search: Record<string, unknown>): ProviderSearch => ({
  v: optionParam(
    search.v,
    DIRECTIONS.map((d) => d.value),
  ),
  view: viewOf(TABS, search.view),
  ...rangeParams.validateSearch(search),
  prices: optionParam(
    search.prices,
    PRICE_VIEWS.map((view) => view.value),
  ),
  chart: optionParam(
    search.chart,
    TREND_METRICS.map((metric) => metric.value),
  ),
  p: PERCENTILE_OPTIONS.slice(1).find((option) => option.value === Number(search.p))?.value,
  for: textParam(search.for),
  ...Object.fromEntries(
    BILLING_PROVIDER_IDS.flatMap((id) =>
      typeof search[id] === "string" ? [[id, search[id]]] : [],
    ),
  ),
});

// The widest range the page offers, to tell a provider nobody has used from a quiet month.
const WIDEST: TimeRange = "30d";

const providerQuery = (provider: string, range: TimeRange) =>
  pageQuery(["provider", provider, range], () => getProviderReport(provider, range));

export const Route = createFileRoute("/_authed/_workspace/providers/$provider")({
  validateSearch,
  loader: async ({ params, location }) => {
    // An unknown provider says so inside the app (ProviderPage). Throwing notFound() would show
    // it in place of the whole app, sidebar included.
    if (!isKnownProvider(params.provider)) return null;
    const search = validateSearch(location.search);
    const report = await loadPage(providerQuery(params.provider, rangeOf(search)));
    // Nothing ran here this month: look back further before leading with how to start.
    const unused =
      report.jobs === 0 &&
      !search.range &&
      (await loadPage(providerQuery(params.provider, WIDEST))).jobs === 0;
    return { report, unused };
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: ProviderPage,
});

// Keyed by provider, so moving to another provider's page starts from its own loaded report.
function ProviderPage() {
  const loaded = Route.useLoaderData();
  // Modal isn't released: its page is there only behind its flag.
  const modal = useFlag("provider-modal");
  if (!loaded || (loaded.report.provider === "modal" && !modal)) return <PageNotFound />;
  const { report, unused } = loaded;
  return <ProviderBody key={report.provider} first={report} unused={unused} />;
}

function ProviderBody({ first, unused }: { first: ProviderReport; unused: boolean }) {
  const { provider } = first;
  const search = Route.useSearch();
  const range = rangeOf(search);
  const setSearch = useSetSearch<ProviderSearch>();
  const { report } = usePageReport(providerQuery(provider, range), first);
  const info = providerInfo(provider);
  usePageTitle(info.name);
  const catalog = reportCatalog(report);
  // Nothing ran here in the widest range: lead with how to start instead of empty numbers.
  const [notSetUp] = useState(unused && (!!info.example || isSandboxProvider(provider)));
  const { icon, tile } = providerStyle(provider);
  const connectUrl = providerPlans(provider)?.connectUrl;
  // Hosted providers with a label per size can run a workflow as an evaluation.
  const evaluable = provider !== "github" && evaluationSizes(provider).length > 0;
  const { current, user } = Route.useRouteContext();
  const { setup, update, updateModal, reload } = useProviderSetup(current.workspace.id);
  const status = setup && setupStatus(setup, provider, report.jobs > 0 || !unused);
  // With usage methods, connecting sits in their section instead of a card of its own.
  const methodsOn = useFlag("provider-api");
  // A sandbox provider bills by the second in the workspace's own account: no runner prices here.
  const tabs = TABS.filter(
    (tab) =>
      (evaluable || tab.value !== "evaluations") &&
      (!isSandboxProvider(provider) || tab.value !== "pricing"),
  ).map((tab) =>
    tab.value === "connection" && status?.rejected ? { ...tab, warning: true } : tab,
  );
  const view = tabs.find((tab) => tab.value === search.view)?.value ?? "overview";

  function chooseRange(next: TimeRange) {
    setSearch(toSearch(next));
  }

  // Kept for the tab, so another provider's page opens in the same direction.
  if (search.v) sessionStorage.setItem("proto-direction", search.v);
  const picked = search.v ?? sessionStorage.getItem("proto-direction") ?? "a";
  const direction = DIRECTIONS.find((d) => d.value === picked) ?? DIRECTIONS[0];
  const switcher = (
    <nav
      aria-label="Prototype direction"
      className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 gap-1 rounded-full border bg-popover p-1 text-sm shadow-lg"
    >
      {DIRECTIONS.map((d) => (
        <Link
          key={d.value}
          to="."
          search={{ v: d.value } as never}
          resetScroll={false}
          className={cn(
            "rounded-full px-3 py-1",
            d === direction ? "bg-foreground text-background" : "text-muted-foreground",
          )}
        >
          {d.label}
        </Link>
      ))}
    </nav>
  );
  if (direction.body) {
    const Body = direction.body;
    const manager = canManage(current.role);
    const proto: ProtoProps = {
      report,
      catalog,
      range,
      rangePicker: <TimeRangePicker {...PROVIDER_RANGES} value={range} onChange={chooseRange} />,
      fresh: notSetUp,
      evaluable,
      manager,
      status,
      stepCount: setup?.steps.length ?? 0,
      keyConnected: setup?.modal?.connected ?? false,
      os: relayOs(catalog),
      reconnect: status?.rejected ? (
        <ReconnectBanner
          provider={provider}
          status={status}
          signIn={!!setup && (setup.signIn as string[]).includes(provider)}
          manager={manager}
        />
      ) : null,
      connection: (
        <ConnectionTab
          workspaceId={current.workspace.id}
          provider={provider}
          setup={setup}
          ran={report.jobs > 0 || !unused}
          manager={manager}
          account={current.installations[0]}
          onConnection={update}
          onModal={updateModal}
          onDisconnected={reload}
        />
      ),
      managing: search.view === "connection",
      onManage: (open) => setSearch({ view: open ? "connection" : undefined }),
    };
    return (
      <section className="@container/provider grid grid-cols-1 gap-8 pb-12">
        <Link
          to="/providers"
          className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon aria-hidden className="size-4" />
          Providers
        </Link>
        <header
          className={cn(
            "flex items-center justify-between gap-3",
            direction.value === "b" && "max-w-4xl",
          )}
        >
          <div className="flex min-w-0 items-center gap-3">
            <span className={cn(TILE, "size-11 rounded-[10px] [&_svg]:scale-150", tile)}>
              {icon}
            </span>
            <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
            <span className="max-sm:hidden">
              <TrustLabel provider={info} />
            </span>
          </div>
          {evaluable && manager && <EvaluateButton provider={provider} />}
        </header>
        <Body {...proto} />
        {switcher}
      </section>
    );
  }

  return (
    <section className="@container/provider grid grid-cols-1 gap-8">
      <Link
        to="/providers"
        className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        Providers
      </Link>

      {/* The buttons share the title's row while it keeps 28rem; narrower, they wrap below it. */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 grow basis-md items-center gap-3.5">
          <span className={cn(TILE, "size-12 rounded-[10px] [&_svg]:scale-150", tile)}>{icon}</span>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
              <TrustLabel provider={info} />
              {status && <SetupChip provider={provider} status={status} />}
            </div>
            <p className="text-muted-foreground">{info.summary}</p>
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          {/* Before its first job here, connecting it is in Set up; after, its dashboard. */}
          {!(notSetUp && connectUrl) && info.dashboardUrl && (
            <ExternalLink href={info.dashboardUrl}>Open dashboard</ExternalLink>
          )}
          {info.docsUrl && <ExternalLink href={info.docsUrl}>Docs</ExternalLink>}
        </div>
      </header>

      <div>
        <PageTabs tabs={tabs} value={view} />

        {view === "evaluations" && (
          <SectionBoundary>
            <EvaluationsTab provider={provider} canStart={canManage(current.role)} />
          </SectionBoundary>
        )}

        {view === "connection" && search.for && search.for !== user.id && <OtherAccountNotice />}
        {view === "connection" && (
          <ConnectionTab
            workspaceId={current.workspace.id}
            provider={provider}
            setup={setup}
            ran={report.jobs > 0 || !unused}
            manager={canManage(current.role)}
            account={current.installations[0]}
            onConnection={update}
            onModal={updateModal}
            onDisconnected={reload}
          />
        )}

        {view === "pricing" && (
          <div className="grid gap-8">
            <SectionBoundary>
              <ProviderPlans provider={provider} />
            </SectionBoundary>
            <SectionBoundary>
              {catalog.length ? (
                <MachinePrices
                  provider={provider}
                  catalog={catalog}
                  runners={report.runners}
                  view={search.prices ?? "grid"}
                  onView={(prices) => setSearch({ prices: unlessDefault(prices, "grid") })}
                />
              ) : (
                // Providers operators added have one price and no catalog.
                <Prices prices={report.prices} />
              )}
            </SectionBoundary>
            <SectionBoundary>
              <PriceChanges prices={report.prices} />
            </SectionBoundary>
          </div>
        )}

        {view === "overview" && (
          <div className="grid gap-8">
            {status && (
              <ReconnectBanner
                provider={provider}
                status={status}
                signIn={!!setup && (setup.signIn as string[]).includes(provider)}
                manager={canManage(current.role)}
              />
            )}
            {methodsOn && (
              <SectionBoundary>
                <UsageMethods
                  provider={provider}
                  subscribed={status ? status.app : null}
                  keyConnected={setup?.modal?.connected ?? false}
                  connectUrl={connectUrl}
                  manager={canManage(current.role)}
                />
              </SectionBoundary>
            )}
            {notSetUp && isSandboxProvider(provider) ? (
              <SandboxSetUp
                provider={provider}
                os={relayOs(catalog)}
                connected={setup?.modal?.connected ?? false}
                card={!methodsOn}
              />
            ) : notSetUp ? (
              <SetUp
                provider={provider}
                os={relayOs(catalog)}
                connectUrl={methodsOn ? undefined : connectUrl}
              />
            ) : (
              <div className="grid gap-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="font-semibold">Your usage</h2>
                  <TimeRangePicker {...PROVIDER_RANGES} value={range} onChange={chooseRange} />
                </div>
                {report.jobs === 0 ? (
                  <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-sm text-muted-foreground">
                    No jobs in this workspace ran on {info.name} in {rangePhrase(range)}. Once one
                    does, its numbers show up here.
                  </p>
                ) : (
                  <>
                    <SectionBoundary>
                      <Totals report={report} />
                    </SectionBoundary>
                    <SectionBoundary>
                      <ProviderTrendsCard
                        provider={provider}
                        range={range}
                        metric={search.chart ?? "wait"}
                        percentile={search.p ?? 50}
                        onMetric={(chart) => setSearch({ chart: unlessDefault(chart, "wait") })}
                        onPercentile={(p) => setSearch({ p: unlessDefault(p, 50) })}
                      />
                    </SectionBoundary>
                    <SectionBoundary>
                      <Runners report={report} />
                    </SectionBoundary>
                    <SectionBoundary>
                      <Workflows report={report} />
                    </SectionBoundary>
                    <p className="text-xs text-muted-foreground">
                      {costNote(report)} Costs are estimates at list prices (checked{" "}
                      {report.pricesChecked}), before plan allowances or discounts.
                    </p>
                  </>
                )}
              </div>
            )}

            {!notSetUp && info.example && (
              <div className="grid max-w-3xl gap-3">
                <h2 className="font-semibold">Use it</h2>
                <p className="text-sm text-muted-foreground">
                  Add a relay job in front of a job, and the <RouterLink /> sends it to {info.name}{" "}
                  when {info.name} is next in your runner order. Its jobs show up here a minute
                  after they finish.
                </p>
                <RelayYaml os={relayOs(catalog)} />
              </div>
            )}
          </div>
        )}
      </div>
      {switcher}
    </section>
  );
}

/** The OS a relay job asks for to reach this provider: Linux, unless it only runs Mac or Windows. */
function relayOs(catalog: ReturnType<typeof reportCatalog>) {
  const platforms = new Set(catalog.map((group) => group.platform));
  if (!catalog.length || platforms.has("linux") || platforms.has("arm")) return "linux";
  return platforms.has("macos") ? "macos" : "windows";
}

/** A job routed through RelayRunner's reusable relay workflow, as in the getting-started docs. */
function RelayYaml({ os }: { os: string }) {
  return (
    <CodeBlock
      code={[
        "jobs:",
        "  relay:",
        "    uses: relayrunner/actions/.github/workflows/relay.yml@v1",
        "    with:",
        `      os: ${os}`,
        "",
        "  test:",
        "    needs: relay",
        "    runs-on: ${{ needs.relay.outputs.runner }}",
      ].join("\n")}
      lang="yaml"
      className="rounded-lg"
    />
  );
}

function RouterLink() {
  return (
    <Link to="/router" className="underline underline-offset-2 hover:text-foreground">
      Router
    </Link>
  );
}

/** For a provider no job has used yet: the steps to send it a first job. */
function SetUp({
  provider,
  os,
  connectUrl,
}: {
  provider: string;
  os: string;
  connectUrl: string | undefined;
}) {
  const { name, example, setup } = providerInfo(provider);
  if (!example) return null;
  return (
    <div className="grid max-w-3xl gap-8">
      {connectUrl && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4">
          <div className="grid gap-0.5">
            <span className="font-medium">Connect {name}</span>
            <span className="text-sm text-muted-foreground">
              Install its GitHub App on your organization to start sending it jobs.
            </span>
          </div>
          <ExternalLink href={connectUrl} primary>
            Connect
          </ExternalLink>
        </div>
      )}
      <div className="grid gap-3">
        <h2 className="font-semibold">Set up</h2>
        <p className="text-sm text-muted-foreground">
          No jobs in this workspace have run on {name} yet. To send it one:
        </p>
        <ol className="grid list-decimal gap-3 pl-5 text-sm marker:text-muted-foreground">
          {setup && <li>{setup}</li>}
          <li>
            Add {name} to your runner order on the <RouterLink /> page.
          </li>
          <li>
            <div className="grid gap-2.5">
              <span>Add a relay job in front of the job, and run the job from its output.</span>
              <RelayYaml os={os} />
            </div>
          </li>
          <li>Its jobs show up here, with their cost, a minute after they finish.</li>
        </ol>
      </div>
    </div>
  );
}

/**
 * For a sandbox provider no job has used yet: connect the account in its Connection tab first,
 * then the same Router and relay steps as a runner cloud.
 */
function SandboxSetUp({
  provider,
  os,
  connected,
  card,
}: {
  provider: string;
  os: string;
  connected: boolean;
  /** The connect card above the steps, left out where the usage methods have it. */
  card: boolean;
}) {
  const { name } = providerInfo(provider);
  // RelayRunner's own account runs these, so there's nothing to connect.
  const connects = !isApiProvider(provider);
  return (
    <div className="grid max-w-3xl gap-8">
      {card && connects && !connected && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4">
          <div className="grid gap-0.5">
            <span className="font-medium">Connect your {name} account</span>
            <span className="text-sm text-muted-foreground">
              Paste a {name} token, and each job the Router sends here starts a sandbox in your
              account.
            </span>
          </div>
          <Button asChild>
            <Link to="." search={{ view: "connection" }}>
              Connect {name}
            </Link>
          </Button>
        </div>
      )}
      <div className="grid gap-3">
        <h2 className="font-semibold">Set up</h2>
        <p className="text-sm text-muted-foreground">
          No jobs in this workspace have run on {name} yet. To send it one:
        </p>
        <ol className="grid list-decimal gap-3 pl-5 text-sm marker:text-muted-foreground">
          {connects && (
            <li className={cn(connected && "text-muted-foreground")}>
              {connected ? (
                `Your ${name} account is connected.`
              ) : (
                <>
                  Connect your {name} account on the{" "}
                  <Link
                    to="."
                    search={{ view: "connection" }}
                    className="text-go hover:text-go-hover"
                  >
                    Connection
                  </Link>{" "}
                  tab.
                </>
              )}
            </li>
          )}
          <li>
            Add {connects ? name : "Balance"} to your runner order on the <RouterLink /> page.
          </li>
          <li>
            <div className="grid gap-2.5">
              <span>Add a relay job in front of the job, and run the job from its output.</span>
              <RelayYaml os={os} />
            </div>
          </li>
          <li>Its jobs show up here a minute after they finish.</li>
        </ol>
      </div>
    </div>
  );
}

function ExternalLink({
  href,
  primary = false,
  children,
}: {
  href: string;
  /** The page's main step, in the green primary style. */
  primary?: boolean;
  children: string;
}) {
  return (
    <Button asChild variant={primary ? "default" : "outline"}>
      <a href={href} target="_blank" rel="noreferrer">
        {children}
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </a>
    </Button>
  );
}

const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toFixed(1)}%` : "—";

function costNote({ provider, unpricedJobs }: ProviderReport) {
  if (provider === "github") return "GitHub's standard runners are free in public repos.";
  if (unpricedJobs > 0)
    return `${plural(unpricedJobs, "job")} ran on runner types without a known price and are left out of the cost.`;
  return "";
}

const quickText = (counts: ProviderCounts) => {
  const share = quickShare(counts);
  return share === null ? null : `${Math.floor(share * 100)}% within a minute`;
};

function waitDetail(report: ProviderReport) {
  const quick = quickText(report);
  return quick ? `Median · ${quick}` : "Median, queued to started";
}

// Failed jobs, and how many of them the runner failed before any step ran.
function failedDetail({ failures, runnerFailures }: ProviderCounts) {
  const jobs = plural(failures, "job");
  return runnerFailures > 0 ? `${jobs} · ${runnerFailures} before a step ran` : jobs;
}

/** A table cell's value with a muted line under it, when there is one. */
function TwoLines({ value, detail }: { value: string; detail: string | null }) {
  return (
    <span className="grid">
      <span>{value}</span>
      {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
    </span>
  );
}

function Totals({ report }: { report: ProviderReport }) {
  const { jobs, failures, billedMinutes, stat } = report;
  return (
    <div className="grid grid-cols-2 gap-3 @min-[30rem]/provider:grid-cols-3 @min-[60rem]/provider:grid-cols-6">
      <StatTile label="Jobs" value={<Count value={jobs} />} />
      <StatTile
        label="Billed minutes"
        value={minutes(billedMinutes)}
        detail="As the provider bills them"
      />
      <StatTile label="Estimated cost" value={costText(report)} detail="At list prices" />
      <StatTile
        label="Typical job"
        value={medianText(stat)}
        detail={stat.p90Ms === null ? "Median of successful jobs" : `Median · ${p90Text(stat)}`}
      />
      <StatTile label="Queue wait" value={clock(stat.waitMs)} detail={waitDetail(report)} />
      <StatTile label="Failed" value={percent(failures, jobs)} detail={failedDetail(report)} />
    </div>
  );
}

const [RunnerReport, useRunnerReport] = createCellContext<ProviderReport>("Runner types");

// A runner type's export: its jobs, times in seconds, rate and cost in USD.
const RUNNER_EXPORT_COLUMNS: ExportColumn<ProviderRunner>[] = [
  { header: "Runner", value: (runner) => runner.label },
  { header: "Jobs", value: (runner) => runner.jobs },
  { header: "Failed", value: (runner) => runner.failures },
  { header: "Typical job (s)", value: (runner) => seconds(runner.stat.medianMs) },
  { header: "p90 job (s)", value: (runner) => seconds(runner.stat.p90Ms) },
  { header: "Queue wait (s)", value: (runner) => seconds(runner.stat.waitMs) },
  { header: "Billed minutes", value: (runner) => runner.billedMinutes },
  { header: "Rate (USD/min)", value: (runner) => runner.perMinute },
  { header: "Est. cost (USD)", value: (runner) => runner.cost },
];

const runnerColumn = dataTableColumns<ProviderRunner>();
const runnerColumns = runnerColumn.columns([
  runnerColumn.accessor((runner) => runner.label, {
    id: "runner",
    header: "Runner",
    sortFn: "text",
    cell: ({ row }) => <RunnerCell runner={row.original} />,
  }),
  runnerColumn.accessor("jobs", {
    header: "Jobs",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ getValue }) => <Count value={getValue()} />,
  }),
  runnerColumn.accessor((runner) => runner.stat.medianMs ?? undefined, {
    id: "typical",
    header: "Typical",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => (
      <span title={p90Text(row.original.stat)}>{medianText(row.original.stat)}</span>
    ),
  }),
  runnerColumn.accessor((runner) => runner.stat.waitMs ?? undefined, {
    id: "wait",
    header: "Queue wait",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => (
      <TwoLines value={clock(row.original.stat.waitMs)} detail={quickText(row.original)} />
    ),
  }),
  runnerColumn.accessor((runner) => runner.perMinute ?? undefined, {
    id: "rate",
    header: "Rate",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => rateText(row.original.perMinute),
  }),
  runnerColumn.accessor("cost", {
    header: "Est. cost",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ row }) => costText(row.original),
  }),
  runnerColumn.accessor((runner) => (runner.jobs ? runner.failures / runner.jobs : undefined), {
    id: "failed",
    header: "Failed",
    sortFn: "basic",
    sortDescFirst: true,
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row: { original: runner } }) => (
      <TwoLines
        value={percent(runner.failures, runner.jobs)}
        detail={runner.runnerFailures > 0 ? `${runner.runnerFailures} before a step ran` : null}
      />
    ),
  }),
]);

function RunnerCell({ runner }: { runner: ProviderRunner }) {
  const { provider, runners, jobs } = useRunnerReport();
  const { mono, bar } = providerStyle(provider);
  const spec = runnerSpec(provider, runner);
  return (
    <div className="grid min-w-36 gap-1.5 sm:min-w-48">
      <span title={runner.label} className="truncate">
        <RunnerLink
          runner={runner}
          mark={false}
          specsShown
          className={cn(mono && "font-mono text-[13px]")}
        >
          {runnerName(provider, runner.label)}
        </RunnerLink>
        {spec && <span className="text-xs text-muted-foreground"> · {spec}</span>}
      </span>
      {runners.length > 1 && (
        <span aria-hidden className="h-[3px] overflow-hidden rounded-full bg-raised-2">
          <span
            className={cn("block h-full rounded-full", bar)}
            style={{ width: `${Math.max((runner.jobs / jobs) * 100, 2)}%` }}
          />
        </span>
      )}
    </div>
  );
}

/** Each runner type the jobs asked for, busiest first, with its share of the jobs. */
function Runners({ report }: { report: ProviderReport }) {
  return (
    <RunnerReport value={report}>
      <DataTable
        caption="Runner types"
        columns={runnerColumns}
        data={report.runners}
        getRowId={(runner) => runner.key}
        exportAs={{ name: `${report.provider}-runners`, columns: RUNNER_EXPORT_COLUMNS }}
      />
    </RunnerReport>
  );
}

/** The workflows that sent the most jobs here. */
function Workflows({ report }: { report: ProviderReport }) {
  if (report.workflows.length === 0) return null;
  return (
    <div className="rounded-xl border bg-card">
      <h3 className="px-4 pt-3 pb-2 font-semibold">Busiest workflows</h3>
      <ul>
        {report.workflows.map((w) => (
          <li
            key={`${w.repository}/${w.workflow}`}
            className="flex items-baseline justify-between gap-4 border-t px-4 py-2.5 text-sm"
          >
            <span className="min-w-0 truncate">
              <WorkflowLink repository={w.repository} workflow={w.workflow} />{" "}
              <span className="text-xs text-muted-foreground">{w.repository}</span>
            </span>
            <span className="whitespace-nowrap text-muted-foreground tabular-nums">
              {plural(w.jobs, "job")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const dayText = (day: string) =>
  new Date(dayMs(day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/** The provider's list prices today, one row per runner type. */
function Prices({ prices }: { prices: RatePrices[] }) {
  if (prices.length === 0) return null;
  const now = Date.now();
  return (
    <div className="grid max-w-3xl gap-3">
      <h2 className="font-semibold">Machine prices</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <tbody>
            {prices.map(({ rate, per, history }) => {
              const today = priceAt(history, now);
              return (
                <tr key={rate} className="border-b last:border-0">
                  <td className="px-3 py-2.5 sm:px-4">{rateName(rate)}</td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums sm:px-4">
                    {rateText(today?.usd ?? null)}
                    {per === "vcpu" && " per vCPU"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Every time one of the provider's prices changed, newest first, as a footnote. Jobs are priced
 * at the rate on the day they ran.
 */
function PriceChanges({ prices }: { prices: RatePrices[] }) {
  if (prices.length === 0) return null;
  const now = Date.now();
  const changes = prices
    .flatMap(({ rate, history }) =>
      history.slice(1).map((row, i) => ({
        key: `${rate}:${row.from}`,
        from: row.from,
        text: `${rateName(rate)}: ${rateText(history[i]!.usd)} to ${rateText(row.usd)}`,
      })),
    )
    // A change shows from the day it takes effect, not before.
    .filter((change) => dayMs(change.from) <= now)
    .sort((a, b) => b.from.localeCompare(a.from));
  return (
    <div className="grid max-w-3xl gap-2 text-sm text-muted-foreground">
      <h2 className="font-semibold text-foreground">Price changes</h2>
      {changes.length === 0 ? (
        <p>There haven't been any price changes since tracking started.</p>
      ) : (
        <>
          <ul className="grid gap-1 tabular-nums">
            {changes.map((change) => (
              <li key={change.key}>
                {dayText(change.from)}. {change.text}
              </li>
            ))}
          </ul>
          <p className="text-xs">A job is priced at the rate on the day it ran.</p>
        </>
      )}
    </div>
  );
}
